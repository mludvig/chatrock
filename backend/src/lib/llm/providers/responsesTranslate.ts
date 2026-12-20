// Pure Block[]/NeutralMessage[] <-> Bedrock Responses (OpenAI Responses API) item[]
// translation. No I/O, no SDK client calls — just the two directions, mirroring
// converseTranslate.ts's role for the Converse provider. Kept separate from
// bedrockResponses.ts (which owns the wire protocol / streaming) so it's trivially
// unit-testable.
//
// Structural difference from converseTranslate: Converse's ContentBlock[] nests
// everything (including tool calls/results) inside one role-tagged Message.
// Responses' `input` is a FLAT array of items — a tool_call/tool_result/thinking
// block becomes its own top-level item, not part of a role/content message. So
// translation from the neutral format operates on the whole NeutralMessage[]
// array (fromNeutralMessages), not per-message like Converse's fromNeutralMessage.
//
// See docs/adr/0048-openai-models-on-bedrock-runtime.md for the empirically-confirmed
// wire shapes this maps onto (SSE event names, call_id round-tripping, reasoning
// encrypted payload sizes).
import type { ResponseInputItem, ResponseOutputItem, ResponseInputContent, ResponseFunctionCallOutputItemList } from 'openai/resources/responses/responses'
import {
  type Block, type NeutralMessage, type MediaSource, type DocumentFormat, type DocumentRef,
  type ToolResultEntry as NeutralToolResultEntry,
  encodeOpaque, decodeOpaque,
} from '../blocks'
import { textDocument } from '../documents'

interface ResponsesReasoning {
  id: string
  encryptedContent?: string
  // The model that produced this reasoning — the only one that can decrypt it.
  model?: string
}

// ── media helpers ────────────────────────────────────────────────────────────

function mediaSourceToDataUrl(source: MediaSource, mime: string): string {
  if ('bytes' in source) return `data:${mime};base64,${Buffer.from(source.bytes).toString('base64')}`
  // Not hydrated to bytes before reaching here — shouldn't happen in practice
  // (the caller hydrates from S3 the same way Converse's path does), but fail
  // soft rather than throw so a translation bug never becomes an outage.
  return source.s3Uri
}

const INLINE_TEXT_DOCUMENT_FORMATS: DocumentFormat[] = ['txt', 'md', 'csv']

function documentContent(doc: DocumentRef): { type: 'input_text'; text: string } | { type: 'input_file'; filename: string; file_data: string } {
  if (INLINE_TEXT_DOCUMENT_FORMATS.includes(doc.format)) {
    return { type: 'input_text', text: textDocument(doc) }
  }
  return { type: 'input_file', filename: doc.name, file_data: mediaSourceToDataUrl(doc.source, 'application/pdf') }
}

// ── output items (one round's result) -> neutral ────────────────────────────

export function toNeutral(items: ResponseOutputItem[], modelId: string): Block[] {
  const out: Block[] = []
  for (const item of items) {
    if (item.type === 'message') {
      for (const part of item.content) {
        if (part.type === 'output_text' && part.text) {
          out.push({ kind: 'text', text: part.text })
        } else if (part.type === 'refusal' && part.refusal) {
          // Surfaced as text rather than silently dropped.
          out.push({ kind: 'text', text: part.refusal })
        }
      }
    } else if (item.type === 'reasoning') {
      // GPT fills `summary`; Kimi K3 leaves it empty and returns raw `reasoning_text` content.
      const text = item.summary.length > 0
        ? item.summary.map(s => s.text).join('\n\n')
        : (item.content ?? []).map(c => c.text).join('\n\n')
      out.push({
        kind: 'thinking',
        text,
        opaque: encodeOpaque('bedrock-responses', {
          id: item.id,
          ...(item.encrypted_content ? { encryptedContent: item.encrypted_content } : {}),
          model: modelId,
        } satisfies ResponsesReasoning),
      })
    } else if (item.type === 'function_call') {
      out.push({
        kind: 'tool_call',
        callId: item.call_id,
        name: item.name,
        input: (() => { try { return JSON.parse(item.arguments) } catch { return {} } })(),
      })
    }
    // Other item types (web_search_call, computer_call, image_generation_call, etc.)
    // aren't produced by this app's tool set and are dropped — same convention as
    // converseTranslate.toNeutral dropping cachePoint.
  }
  return out
}

// ── neutral history -> input items (flat; see file header) ─────────────────

function toolResultOutput(entries: NeutralToolResultEntry[]): string | ResponseFunctionCallOutputItemList {
  if (entries.every(e => e.kind === 'text')) {
    return entries.filter((e): e is Extract<NeutralToolResultEntry, { kind: 'text' }> => e.kind === 'text').map(e => e.text).join('\n\n')
  }
  return entries.map(e => e.kind === 'text'
    ? { type: 'input_text' as const, text: e.text }
    : e.kind === 'document'
      ? documentContent(e.document)
      : { type: 'input_image' as const, detail: 'auto' as const, image_url: mediaSourceToDataUrl(e.image.source, `image/${e.image.format}`) })
}

// Explicit prompt-cache breakpoint: GPT-6.2 Sol and 6.3 Astra cache nothing without one.
// See docs/adr/0076-explicit-prompt-cache-breakpoints-on-the-responses-api.md.
export const CACHE_BREAKPOINT = { prompt_cache_breakpoint: { mode: 'explicit' } } as const

// Put a breakpoint on the last input_text in out[from..]: a user message's text, or a tool
// result's output (a plain-string output becomes a one-part input_text list to carry it).
// GPT-6.x accepts breakpoints on input_text only, so a range with no text gets none.
function markCacheBoundary(out: ResponseInputItem[], from: number): void {
  for (let i = out.length - 1; i >= from; i--) {
    const item = out[i] as { role?: string; type?: string; content?: unknown; output?: unknown }
    if (item.type === 'function_call_output' && typeof item.output === 'string') {
      item.output = [{ type: 'input_text', text: item.output, ...CACHE_BREAKPOINT }]
      return
    }
    const parts = item.type === 'function_call_output' ? item.output : item.role === 'user' ? item.content : undefined
    if (!Array.isArray(parts)) continue
    for (let j = parts.length - 1; j >= 0; j--) {
      if (parts[j].type !== 'input_text') continue
      parts[j] = { ...parts[j], ...CACHE_BREAKPOINT }
      return
    }
  }
}

/** `cacheBoundaryIndex`: the message whose last text carries a cache breakpoint; -1 or
 *  omitted for none. */
export function fromNeutralMessages(messages: NeutralMessage[], modelId: string, cacheBoundaryIndex = -1): ResponseInputItem[] {
  const out: ResponseInputItem[] = []

  for (const [msgIndex, msg] of messages.entries()) {
    const msgStart = out.length
    let pending: ResponseInputContent[] = []
    const flush = () => {
      if (pending.length === 0) return
      out.push({ role: msg.role, content: pending } as ResponseInputItem)
      pending = []
    }

    for (const block of msg.content) {
      switch (block.kind) {
        case 'text':
          pending.push(
            msg.role === 'assistant'
              ? ({ type: 'output_text', text: block.text, annotations: [] } as unknown as ResponseInputContent)
              : { type: 'input_text', text: block.text },
          )
          break

        case 'image':
          pending.push({ type: 'input_image', detail: 'auto', image_url: mediaSourceToDataUrl(block.image.source, `image/${block.image.format}`) })
          break

        case 'document':
          pending.push(documentContent(block.document))
          break

        case 'thinking': {
          flush()
          // Foreign/absent opaque -> drop (defense in depth; sanitizeHistory in
          // bedrockResponses.ts is the primary filter run before this).
          if (!block.opaque || block.opaque.provider !== 'bedrock-responses') break
          const { id, encryptedContent, model } = decodeOpaque<ResponsesReasoning>(block.opaque)
          // Reasoning replays only to the model that produced it; any other model rejects it
          // (see docs/adr/0052-encrypted-reasoning-replays-only-to-its-own-model.md).
          if (model !== modelId) break
          out.push({
            type: 'reasoning',
            id,
            summary: block.text ? [{ type: 'summary_text', text: block.text }] : [],
            ...(encryptedContent ? { encrypted_content: encryptedContent } : {}),
          } as ResponseInputItem)
          break
        }

        case 'tool_call':
          flush()
          out.push({ type: 'function_call', call_id: block.callId, name: block.name, arguments: JSON.stringify(block.input) } as ResponseInputItem)
          break

        case 'tool_result':
          flush()
          out.push({ type: 'function_call_output', call_id: block.callId, output: toolResultOutput(block.entries) } as ResponseInputItem)
          break
      }
    }
    flush()
    if (msgIndex === cacheBoundaryIndex) markCacheBoundary(out, msgStart)
  }

  return out
}
