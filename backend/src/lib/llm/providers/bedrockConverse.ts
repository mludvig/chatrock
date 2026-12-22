import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  ConverseCommand,
  type Message,
  type Tool,
  type ContentBlock,
  type SystemContentBlock,
} from '@aws-sdk/client-bedrock-runtime'
import type { DocumentType } from '@smithy/types'
import { getCapabilities, type ModelSettings } from '../../../config/models'
import { adaptDocuments } from '../documents'
import { ensureBedrockAuth, bedrockRegion } from '../../bedrockAuth'
import type { StreamChunk, TurnResult, TurnRequest, OnceRequest, OnceResult, ChatProvider, TokenUsage } from '../types'
import type { ToolSpec } from '../toolSpec'
import type { NeutralMessage } from '../blocks'
import { toNeutral, fromNeutralMessage, toNeutralMessage } from './converseTranslate'
import { coalesceMessages, healDanglingToolUse, historyHasToolBlocks } from '../sanitize'
import { buildDefaultToolList } from '../toolGating'

export const bedrockClient = new BedrockRuntimeClient({
  region: bedrockRegion(),
})

function buildInferenceParams(modelId: string, settings: ModelSettings) {
  const caps = getCapabilities(modelId)
  const thinkingActive = caps.thinking !== 'none' && settings.thinkingEffort && settings.thinkingEffort !== 'off'

  const inferenceConfig: Record<string, unknown> = { maxTokens: caps.maxOutputTokens ?? 16000 }

  const additionalFields: DocumentType = {}
  if (thinkingActive && caps.thinking === 'adaptive') {
    // display defaults to 'omitted' on the 5-series models (Opus 5/Sonnet 5/etc) —
    // request 'summarized' explicitly or thinking blocks come back text-empty (signature only).
    (additionalFields as Record<string, DocumentType>).thinking = { type: 'adaptive', display: 'summarized' } as DocumentType
    ;(additionalFields as Record<string, DocumentType>).output_config = { effort: settings.thinkingEffort ?? 'low' } as DocumentType
  } else if (caps.thinkingOff) {
    // Omitting the field isn't "off" on every model — Haiku 5.5 reasons anyway.
    (additionalFields as Record<string, DocumentType>).thinking = { type: caps.thinkingOff } as DocumentType
  }

  return {
    inferenceConfig,
    ...(Object.keys(additionalFields as object).length > 0 ? { additionalModelRequestFields: additionalFields } : {}),
  }
}

// The Bedrock SDK uses discriminated unions for Tool / SystemContentBlock /
// ContentBlock — cachePoint is a valid member but TypeScript's structural
// typing requires a cast to the base interface type.
const CACHE_POINT_TOOL    = { cachePoint: { type: 'default' as const } } as unknown as Tool
const CACHE_POINT_SYSTEM  = { cachePoint: { type: 'default' as const } } as unknown as SystemContentBlock
const CACHE_POINT_CONTENT = { cachePoint: { type: 'default' as const } } as unknown as ContentBlock

function toBedrockTool(spec: ToolSpec): Tool {
  return { toolSpec: { name: spec.name, description: spec.description, inputSchema: { json: spec.inputSchema as DocumentType } } }
}

/** Trailing cachePoint so the tool definitions (stable across all turns) get cached
 *  on first use. Empty input -> empty output (no dangling cachePoint-only list).
 *  `cachingEnabled` gates the cachePoint itself — a model with promptCaching:'none'
 *  (e.g. Grok) gets an AccessDeniedException if a cachePoint is sent at all. */
function toBedrockToolsWithCache(tools: ToolSpec[], cachingEnabled: boolean): Tool[] {
  if (tools.length === 0) return []
  return cachingEnabled ? [...tools.map(toBedrockTool), CACHE_POINT_TOOL] : tools.map(toBedrockTool)
}

// Converse-specific requirement: it rejects tool blocks in history without a non-empty
// toolConfig. When the caller has no organic tools to offer but the replayed history
// contains tool_call/tool_result blocks, this re-offers a minimal default set so
// toolConfig is present and valid. (Not needed for a provider without that constraint.)
function buildDefaultToolSet(cachingEnabled: boolean): Tool[] {
  return toBedrockToolsWithCache(buildDefaultToolList(), cachingEnabled)
}

/**
 * Build the system prompt array, with a trailing cachePoint when `cachingEnabled`.
 * Returns undefined when systemPrompt is empty (no dangling cachePoint).
 * See docs/adr/0019-prompt-cache-breakpoint-placement.md — one marker for the
 * whole prompt, so memory/manifest churn invalidates the entire block.
 */
function buildSystemWithCache(systemPrompt: string, cachingEnabled: boolean): SystemContentBlock[] | undefined {
  if (!systemPrompt) return undefined
  const text = { text: systemPrompt } as SystemContentBlock
  return cachingEnabled ? [text, CACHE_POINT_SYSTEM] : [text]
}

/**
 * Return a copy of `messages` with a cachePoint injected after the last block of
 * the message at `boundaryIndex` — the ONE cache marker for this request, placed
 * at the end of the "stable prior" prefix so it replaces (not accumulates) as the
 * conversation grows. boundaryIndex < 0 (nothing stable yet) or `!cachingEnabled`
 * is a no-op.
 *
 * Exception: a cachePoint directly after a document block is a hard
 * ValidationException ("messages.N.content.M.type: Field required") — the document
 * expands into several Anthropic blocks and the marker lands in the middle of them.
 * An image block has no such problem. So the marker goes before any trailing
 * documents, and a message that is nothing but documents gets none at all.
 */
function injectCachePointAt(messages: Message[], boundaryIndex: number, cachingEnabled: boolean): Message[] {
  if (!cachingEnabled || boundaryIndex < 0 || boundaryIndex >= messages.length) return messages
  return messages.map((m, i) => {
    if (i !== boundaryIndex) return m
    const content = m.content ?? []
    let at = content.length
    while (at > 0 && 'document' in (content[at - 1] as object)) at--
    if (at === 0) return m
    return { ...m, content: [...content.slice(0, at), CACHE_POINT_CONTENT, ...content.slice(at)] }
  })
}

// Raw, Bedrock-content-shaped result of one streamed Converse call — distinct from
// the neutral TurnResult (llm/types.ts) that streamTurn() converts it into below.
interface RawTurnResult {
  stopReason: string
  toolUses: Array<{ toolUseId: string; name: string; inputJson: string }>
  content: ContentBlock[]
  usage?: TokenUsage
}

async function* streamOneTurn(
  modelId: string,
  systemPrompt: string,
  messages: Message[],
  tools: Tool[],
  settings: ModelSettings,
  cachingEnabled: boolean,
  abortSignal?: AbortSignal,
  forceToolName?: string,
  recoverThinkingBinding = false,
): AsyncGenerator<StreamChunk, RawTurnResult> {
  // Only attach toolConfig when there is at least one real toolSpec — a list
  // containing only CACHE_POINT_TOOL (no toolSpec) is treated as empty.
  const hasRealTools = tools.some(t => 'toolSpec' in (t as object))
  const inferenceParams: { inferenceConfig: Record<string, unknown>; additionalModelRequestFields?: DocumentType } = buildInferenceParams(modelId, settings)
  if (recoverThinkingBinding) {
    // A model with no off switch at effort off sends no additional fields at all.
    const fields = (inferenceParams.additionalModelRequestFields ??= {}) as Record<string, DocumentType>
    fields.anthropic_beta = ['thinking-binding-controls-2026-08-01']
    fields.thinking = {
      type: 'adaptive',
      ...fields.thinking as Record<string, DocumentType>,
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    }
  }
  const cmd = new ConverseStreamCommand({
    modelId,
    system: buildSystemWithCache(systemPrompt, cachingEnabled),
    messages,
    ...inferenceParams,
    ...(hasRealTools
      ? { toolConfig: { tools, ...(forceToolName ? { toolChoice: { tool: { name: forceToolName } } } : {}) } }
      : {}),
  })

  await ensureBedrockAuth()
  const res = await bedrockClient.send(cmd, ...(abortSignal ? [{ abortSignal }] : []))
  if (!res.stream) throw new Error('No stream in Bedrock response')

  let stopReason = 'end_turn'
  let usage: RawTurnResult['usage']

  // Per-block-index accumulator for verbatim ContentBlock reconstruction
  type BlockAcc =
    | { kind: 'thinking'; textParts: string[]; signature: string | undefined; redactedContent: Uint8Array | undefined }
    | { kind: 'text'; textParts: string[] }
    | { kind: 'toolUse'; toolUseId: string; name: string; inputJson: string }

  const blockAcc: Record<number, BlockAcc> = {}
  const toolUses: Array<{ toolUseId: string; name: string; inputJson: string }> = []

  for await (const event of res.stream) {
    // Block start — record what type this block index is
    if (event.contentBlockStart) {
      const idx = event.contentBlockStart.contentBlockIndex ?? 0
      const start = event.contentBlockStart.start
      if (start?.toolUse) {
        blockAcc[idx] = { kind: 'toolUse', toolUseId: start.toolUse.toolUseId ?? '', name: start.toolUse.name ?? '', inputJson: '' }
        yield { type: 'tool_call_start', toolUseId: start.toolUse.toolUseId ?? '', name: start.toolUse.name ?? '' }
      } else {
        // Text block by default; may become thinking on first reasoningContent delta
        blockAcc[idx] = { kind: 'text', textParts: [] }
      }
    }

    // Block delta
    if (event.contentBlockDelta) {
      const idx = event.contentBlockDelta.contentBlockIndex ?? 0
      const delta = event.contentBlockDelta.delta

      if (delta?.text) {
        // Defensive: Bedrock may not always fire contentBlockStart before the
        // first delta for a plain text block.  Create the accumulator on-the-fly
        // so text is captured in the persisted `turn` chunk's content[].
        if (!blockAcc[idx]) {
          blockAcc[idx] = { kind: 'text', textParts: [] }
        }
        const acc = blockAcc[idx]
        if (acc.kind === 'thinking') {
          yield { type: 'thinking_delta', text: delta.text }
          acc.textParts.push(delta.text)
        } else if (acc.kind === 'text') {
          yield { type: 'delta', text: delta.text }
          acc.textParts.push(delta.text)
        }
      } else if (delta?.reasoningContent) {
        // Upgrade block to thinking on first reasoning delta
        let acc = blockAcc[idx]
        if (acc?.kind !== 'thinking') {
          acc = { kind: 'thinking', textParts: [], signature: undefined, redactedContent: undefined }
          blockAcc[idx] = acc
        }
        const thinkAcc = acc as Extract<BlockAcc, { kind: 'thinking' }>

        if (delta.reasoningContent.text !== undefined) {
          thinkAcc.textParts.push(delta.reasoningContent.text)
          yield { type: 'thinking_delta', text: delta.reasoningContent.text }
        }
        if (delta.reasoningContent.signature !== undefined) {
          thinkAcc.signature = delta.reasoningContent.signature
        }
        if (delta.reasoningContent.redactedContent !== undefined) {
          thinkAcc.redactedContent = delta.reasoningContent.redactedContent as Uint8Array
        }
      } else if (delta?.toolUse?.input) {
        const acc = blockAcc[idx]
        if (acc?.kind === 'toolUse') acc.inputJson += delta.toolUse.input
      }
    }

    // Block stop — emit UI events + finalise the block in blockAcc
    if (event.contentBlockStop) {
      const idx = event.contentBlockStop.contentBlockIndex ?? 0
      const acc = blockAcc[idx]
      if (acc?.kind === 'thinking') {
        yield { type: 'thinking_done' }
      }
      if (acc?.kind === 'toolUse') {
        const tu = { toolUseId: acc.toolUseId, name: acc.name, inputJson: acc.inputJson }
        toolUses.push(tu)
        yield { type: 'tool_call', toolUseId: tu.toolUseId, name: tu.name, input: tu.inputJson }
      }
    }

    // Message stop
    if (event.messageStop) {
      stopReason = event.messageStop.stopReason ?? 'end_turn'
    }

    // Usage metadata — emit a usage chunk
    if (event.metadata?.usage) {
      const u = event.metadata.usage
      usage = {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        ...(u.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: u.cacheReadInputTokens } : {}),
        ...(u.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: u.cacheWriteInputTokens } : {}),
      }
      yield { type: 'usage', usage }
    }
  }

  // Build verbatim content[] by block index order
  const content: ContentBlock[] = []
  const blockIndices = Object.keys(blockAcc).map(Number).sort((a, b) => a - b)
  for (const idx of blockIndices) {
    const acc = blockAcc[idx]
    if (acc.kind === 'thinking') {
      if (acc.redactedContent !== undefined) {
        content.push({ reasoningContent: { redactedContent: acc.redactedContent } })
      } else {
        content.push({
          reasoningContent: {
            reasoningText: {
              text: acc.textParts.join(''),
              signature: acc.signature ?? '',
            },
          },
        })
      }
    } else if (acc.kind === 'text') {
      const text = acc.textParts.join('')
      if (text) content.push({ text })
    } else if (acc.kind === 'toolUse') {
      content.push({
        toolUse: {
          toolUseId: acc.toolUseId,
          name: acc.name,
          input: (() => { try { return JSON.parse(acc.inputJson) } catch { return {} } })(),
        },
      })
    }
  }

  return { stopReason, toolUses, content, usage }
}

// ── One-shot non-streaming call (used for title generation) ──────────────────

// Provider-internal: the exported entry point is `once` below (and loop.ts's
// converseOnce above it), which is where the call gets logged.
async function sendConverseOnce(
  modelId: string,
  systemPrompt: string,
  messages: Message[],
  options?: { maxTokens?: number },
): Promise<OnceResult> {
  const caps = getCapabilities(modelId)
  // This is a one-shot deterministic-output helper (title/summary/JSON extraction) —
  // never reasoning. Turn thinking off where the model has a switch for it (caps.thinkingOff);
  // the text block is found by kind below, so a model that reasons anyway still works.
  const additionalModelRequestFields = caps.thinkingOff ? { thinking: { type: caps.thinkingOff } } : undefined
  const cmd = new ConverseCommand({
    modelId,
    system: systemPrompt ? [{ text: systemPrompt }] : undefined,
    messages,
    inferenceConfig: { maxTokens: options?.maxTokens ?? 64 },
    additionalModelRequestFields,
  })
  await ensureBedrockAuth()
  const res = await bedrockClient.send(cmd)
  const u = res.usage
  const usage = u ? {
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    ...(u.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: u.cacheReadInputTokens } : {}),
    ...(u.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: u.cacheWriteInputTokens } : {}),
  } : undefined
  const block = res.output?.message?.content?.find(b => 'text' in b)
  const text = block && 'text' in block ? (block.text ?? '').trim() : ''
  return { text, usage }
}

// ── ChatProvider implementation ────────────────────────────────────────────────

// Drop any ThinkingBlock whose opaque isn't ours (or is missing) — a foreign or
// absent signature is a hard Converse ValidationException — then drop any message
// left with zero blocks as a result, before the Bedrock-shape repair passes run.
function stripForeignThinking(messages: NeutralMessage[]): NeutralMessage[] {
  return messages
    .map(m => ({ ...m, content: m.content.filter(b => b.kind !== 'thinking' || b.opaque?.provider === 'bedrock-converse') }))
    .filter(m => m.content.length > 0)
}

function sanitizeHistory(messages: NeutralMessage[]): NeutralMessage[] {
  const filtered = stripForeignThinking(messages)
  const bedrockMessages = filtered.map(fromNeutralMessage)
  const healed = healDanglingToolUse(coalesceMessages(bedrockMessages))
  return healed.map(m => toNeutralMessage(m as { role: 'user' | 'assistant'; content?: ContentBlock[] }))
}

async function* streamTurn(req: TurnRequest): AsyncGenerator<StreamChunk, TurnResult> {
  const caps = getCapabilities(req.modelId)
  const cachingEnabled = caps.promptCaching !== 'none'
  // On Converse, document blocks and PDF support go together: a model without them reads text inline.
  const bedrockMessages = adaptDocuments(req.messages, { pdf: caps.pdf, inlineText: !caps.pdf }).map(fromNeutralMessage)
  const withCache = injectCachePointAt(bedrockMessages, req.cacheBoundaryIndex, cachingEnabled)

  // A model that rejects forced toolChoice gets the forced tool as its only option instead.
  // See docs/adr/0058-forcing-a-tool-without-toolchoice.md.
  const toolChoiceForce = caps.forcedToolChoice === false ? undefined : req.forceToolName
  const offeredTools = req.forceToolName && !toolChoiceForce ? req.tools.filter(t => t.name === req.forceToolName) : req.tools

  let tools = toBedrockToolsWithCache(offeredTools, cachingEnabled)
  if (tools.length === 0 && historyHasToolBlocks(bedrockMessages)) {
    tools = buildDefaultToolSet(cachingEnabled)
  }

  // Bedrock rejects toolChoice together with adaptive thinking — a forced round
  // always runs with thinking off (a tool-choice round needs none anyway).
  const roundSettings = toolChoiceForce ? { ...req.settings, thinkingEffort: 'off' as const } : req.settings

  let gen = streamOneTurn(req.modelId, req.systemPrompt, withCache, tools, roundSettings, cachingEnabled, req.abortSignal, toolChoiceForce)
  let raw: RawTurnResult | undefined
  let emitted = false
  let recoveredBinding = false
  while (true) {
    try {
      const { value, done } = await gen.next()
      if (done) { raw = value; break }
      emitted = true
      yield value
    } catch (e) {
      // Retry only the provider's explicit prefix-binding rejection, before any output.
      // See docs/adr/0070-recover-signed-thinking-prefix-mismatch.md.
      if (emitted || recoveredBinding || req.abortSignal?.aborted ||
          !String(e).includes('bound to a different conversation') ||
          !String(e).includes('thinking')) throw e
      recoveredBinding = true
      console.log(JSON.stringify({ event: 'thinking_prefix_recovery', model: req.modelId }))
      gen = streamOneTurn(req.modelId, req.systemPrompt, withCache, tools, roundSettings, cachingEnabled, req.abortSignal, toolChoiceForce, true)
    }
  }
  if (!raw) throw new Error('bedrockConverse.streamTurn: no result from streamOneTurn')

  return {
    stopReason: raw.stopReason,
    toolUses: raw.toolUses.map(tu => ({ callId: tu.toolUseId, name: tu.name, inputJson: tu.inputJson })),
    content: toNeutral(raw.content),
    usage: raw.usage,
  }
}

async function once(req: OnceRequest): Promise<OnceResult> {
  const pdf = getCapabilities(req.modelId).pdf
  const messages = adaptDocuments(req.messages, { pdf, inlineText: !pdf }).map(fromNeutralMessage)
  return sendConverseOnce(req.modelId, req.systemPrompt, messages, { maxTokens: req.maxTokens })
}

export const bedrockConverseProvider: ChatProvider = {
  id: 'bedrock-converse',
  sanitizeHistory,
  streamTurn,
  once,
}
