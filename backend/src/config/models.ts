// ── Model capabilities ────────────────────────────────────────────────────────

import type { ProviderId } from '../lib/llm/blocks'

export type ThinkingEffort = 'off' | 'low' | 'medium' | 'high' | 'max'

export interface ModelCapabilities {
  provider: ProviderId
  // 'adaptive' = Bedrock Converse's thinking.type=adaptive + output_config.effort (Anthropic);
  // 'effort' = a plain reasoning.effort dial (e.g. OpenAI via Bedrock Responses); 'none' = unsupported.
  thinking: 'adaptive' | 'effort' | 'none'
  // Which of ThinkingEffort's five levels this model accepts. Omit -> all five; every
  // thinking:'effort' model lists them, since those APIs differ on 'off'.
  thinkingLevels?: ThinkingEffort[]
  // The Converse thinking.type sent to turn thinking off (effort 'off', one-shot calls). Omit ->
  // no thinking field at all. Haiku 5.5 takes 'disabled' (it rejects 'between_tools' and still
  // reasons when the field is omitted); Opus/Sonnet 5.6 and Fable 5.2 accept no off switch
  // whatsoever ('disabled' and 'between_tools' are both rejected).
  thinkingOff?: 'disabled'
  // false -> the model rejects a forced toolChoice; a forced round offers only the forced tool
  // instead. Omit -> supported. See docs/adr/0058-forcing-a-tool-without-toolchoice.md.
  forcedToolChoice?: false
  attachments: boolean                          // images
  // PDF input. Text documents (txt/csv/md) work on every model. See docs/adr/0071-pdf-support-separate-from-text-documents.md.
  pdf: boolean
  promptCaching: 'auto' | 'explicit' | 'none'
  maxOutputTokens?: number
}

// Per-send inference settings from the client. Only include supported fields.
export interface ModelSettings {
  thinkingEffort?: ThinkingEffort
  webSearchEnabled?: boolean                        // false disables web tools
  webSearchProvider?: 'jina' | 'agentcore'           // preferred starting provider; web_search can escalate per call
  browserCoreEnabled?: boolean                      // false disables take_screenshot/get_rendered_page
  browserExtendedEnabled?: boolean                  // true enables the scripted browse_web tool
  memoryEnabled?: boolean                           // false skips injection + extraction
  searchEnabled?: boolean                           // false omits the search_history tool from organic tool choice
  responseStyle?: 'concise-visual' | 'standard'
  answerLength?: 'default' | 'short' | 'extensive' // per-chat answer-length override
  injectCurrentDate?: boolean                       // true = prepend timestamp block to user turns
  // Agentic tool-round budget for this turn. Absent -> 'brief'. See docs/adr/0020-research-depth-and-budget-pacing.md.
  researchDepth?: 'brief' | 'extended' | 'deep'
}

// ── Model registry ────────────────────────────────────────────────────────────

export interface Model {
  id: string
  name: string
  // Retired model ids this model takes over — a chat stored with one of them continues on this
  // model. When this model is itself retired, move its id and this whole list to its successor.
  replaces?: string[]
  capabilities: ModelCapabilities
}

// Global cross-region inference profiles — available in the deployment region
// Verified via: aws bedrock list-inference-profiles --region $AWS_REGION --type-equals SYSTEM_DEFINED
export const MODELS: Model[] = [
  // Verified live Dec 2026: images (also inside a tool result), PDF/txt documents, cachePoints and
  // adaptive thinking at every effort work; a forced toolChoice and both thinking off switches
  // ('disabled', 'between_tools') are rejected. Unlike 5.1 it returns signed thinking, and replaying
  // it works — except that a follow-up asking for what only its hidden thinking held stops with
  // content_filtered and no content. Chats from Fable 5.1, Opus 5.6 (signed thinking) and GPT
  // continue on it.
  {
    id: 'global.anthropic.claude-fable-5-2',
    name: 'Claude Fable 5.2',
    replaces: ['global.anthropic.claude-fable-5-1', 'global.anthropic.claude-fable-5'],
    capabilities: { provider: 'bedrock-converse', thinking: 'adaptive', forcedToolChoice: false, attachments: true, pdf: true, promptCaching: 'explicit', maxOutputTokens: 16000 },
  },
  // Opus 5.6 and Sonnet 5.6 verified live Dec 2026: images (also inside a tool result), PDF/txt
  // documents, cachePoints (system, tools and a tool-result boundary), adaptive thinking at every
  // effort and own signed-thinking replay work. A forced toolChoice and both thinking off switches
  // ('disabled', 'between_tools') are rejected; offered only the forced tool, both call it on a
  // relevant request (ADR 0058). Chats switch to and from Opus/Sonnet 5.5, Fable 5.2, Haiku 5.5
  // and GPT-6.1 Sol with reasoning replayed, including inside a tool round.
  {
    id: 'global.anthropic.claude-opus-5-6',
    name: 'Claude Opus 5.6',
    replaces: [
      'global.anthropic.claude-opus-5-5',
      'global.anthropic.claude-opus-5', 'global.anthropic.claude-opus-5-1',
      'global.anthropic.claude-opus-4-8', 'apac.anthropic.claude-opus-4-8',
    ],
    capabilities: { provider: 'bedrock-converse', thinking: 'adaptive', forcedToolChoice: false, attachments: true, pdf: true, promptCaching: 'explicit', maxOutputTokens: 16000 },
  },
  {
    id: 'global.anthropic.claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    replaces: ['global.anthropic.claude-sonnet-5-5', 'global.anthropic.claude-sonnet-5', 'global.anthropic.claude-sonnet-4-6', 'apac.anthropic.claude-sonnet-4-6'],
    capabilities: { provider: 'bedrock-converse', thinking: 'adaptive', forcedToolChoice: false, attachments: true, pdf: true, promptCaching: 'explicit', maxOutputTokens: 16000 },
  },
  // Verified live Oct 2026: images, PDF/txt documents, cachePoints,
  // forced toolChoice (with or without thinking) and adaptive thinking at every effort all
  // work; temperature/topP are rejected as deprecated.
  {
    id: 'global.anthropic.claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    replaces: ['global.anthropic.claude-haiku-4-5-20251001-v1:0', 'apac.anthropic.claude-haiku-4-5-20251001'],
    capabilities: { provider: 'bedrock-converse', thinking: 'adaptive', thinkingOff: 'disabled', attachments: true, pdf: true, promptCaching: 'explicit', maxOutputTokens: 16000 },
  },
  // OpenAI GPT via the Responses API on bedrock-runtime (docs/adr/0048-openai-models-on-bedrock-runtime.md).
  // Always reasons (no 'off' level) — thinkingLevels omits it.
  // Verified live Oct 2026: reasoning.summary 'auto' streams a summary on all
  // four GPT models ('detailed' is barely longer); one reasoning item may carry several summary parts.
  // GPT-6.3 Astra verified live Dec 2026: images (also inside a tool result), PDF and txt documents,
  // tools, forced tool_choice with and without reasoning, own-reasoning replay and every effort level
  // work; 'none' is rejected. It returns encrypted_content, and chats switch to and from 6.2/6 Astra,
  // 6.1 Sol and Opus 5.5 with it replayed. It caches only at an explicit prompt_cache_breakpoint
  // and leaves `instructions` out of the cached prefix (docs/adr/0076-explicit-prompt-cache-breakpoints-on-the-responses-api.md).
  {
    id: 'global.openai.gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    replaces: ['global.openai.gpt-6.2-astra', 'global.openai.gpt-6-astra', 'openai.gpt-6-astra'],
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  // GPT-6.2 Sol verified live Dec 2026: the same as 6.3 Astra, caching included, except that
  // encrypted_content is rarely returned, so reasoning seldom carries over between turns.
  {
    id: 'global.openai.gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  {
    id: 'global.openai.gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    replaces: ['global.openai.gpt-6-sol', 'global.openai.gpt-5.6-sol', 'openai.gpt-5.6-sol'],
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  // Verified live Oct 2026: images (also inside a tool result), PDF/txt documents, tools, forced
  // tool_choice with and without reasoning, every effort level, own-reasoning replay and
  // automatic prompt caching (cache read on the repeat call) all work.
  {
    id: 'global.openai.gpt-6.1-terra',
    name: 'GPT-6.1 Terra',
    replaces: ['global.openai.gpt-5.6-terra', 'openai.gpt-5.6-terra'],
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  {
    id: 'global.openai.gpt-6-luna',
    name: 'GPT-6 Luna',
    replaces: ['global.openai.gpt-5.6-luna', 'openai.gpt-5.6-luna'],
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  // Moonshot Kimi K3 via the Responses API (docs/adr/0051-kimi-k3-on-the-responses-api.md).
  // Verified live Sep 2026: effort accepts none|low|medium|high|xhigh|max
  // ('off' is sent as 'none'); reasoning streams as reasoning_text, with no encrypted_content;
  // images, PDF input_file, tools, forced tool_choice and automatic prompt caching all work.
  {
    id: 'global.moonshotai.kimi-k3',
    name: 'Kimi K3',
    capabilities: {
      provider: 'bedrock-responses',
      thinking: 'effort', thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
      attachments: true, pdf: true, promptCaching: 'explicit',
      maxOutputTokens: 16000,
    },
  },
  // xAI Grok via Bedrock Converse. Verified live Oct 2026 (Grok 4.7):
  // image blocks work; document blocks are rejected ("This model doesn't support documents"), so
  // with pdf off text documents are inlined as text (verified Nov 2026) and PDFs become a note;
  // temperature/topP are rejected (ValidationException); a cachePoint is an AccessDeniedException.
  // Always emits a reasoningContent/redactedContent block regardless of any thinking
  // param tried (Anthropic-style thinking.type=adaptive, reasoning_effort, reasoning.effort) with
  // no observable effect on output — no confirmed effort dial, so thinking is 'none'.
  {
    id: 'global.xai.grok-4.7',
    name: 'Grok 4.7',
    replaces: ['global.xai.grok-4.6'],
    capabilities: { provider: 'bedrock-converse', thinking: 'none', attachments: true, pdf: false, promptCaching: 'none', maxOutputTokens: 16000 },
  },
]

export const DEFAULT_CHAT_MODEL = 'global.anthropic.claude-sonnet-5-6'

// Independent of the narrator model. Use a registry id from either provider.
// See docs/adr/0063-general-visual-artifacts-and-response-style.md.
// Verified live, Oct 2026: SVG flow diagram + interactive road-grade explanation.
export const VISUAL_MODEL = 'global.openai.gpt-6.1-sol'

// The smallest/cheapest model, for short mechanical calls whose output is a title or a
// one-word classification rather than anything the user reads as an answer.
export const TINY_MODEL = 'global.anthropic.claude-haiku-5-5'

// Cheaper model used for auto-title generation only
export const TITLE_MODEL = TINY_MODEL

// Model used for background memory extraction after each turn.
export const MEMORY_EXTRACTION_MODEL = DEFAULT_CHAT_MODEL

// ── Capability helpers ────────────────────────────────────────────────────────

export function getCapabilities(modelId: string): ModelCapabilities {
  return MODELS.find(m => m.id === modelId)?.capabilities
    ?? { provider: 'bedrock-converse', thinking: 'none', attachments: true, pdf: true, promptCaching: 'none' }
}

export function isValidModelId(modelId: string): boolean {
  return MODELS.some(m => m.id === modelId)
}

// A stored model id -> the live model to use for it: unchanged if live, else the model whose
// `replaces` lists it, else undefined. See docs/adr/0050-retired-models-hand-off-to-a-successor.md.
export function currentModelId(modelId: string): string | undefined {
  if (isValidModelId(modelId)) return modelId
  return MODELS.find(m => m.replaces?.includes(modelId))?.id
}

// currentModelId with DEFAULT_CHAT_MODEL as the last resort, for a chat that must have a model.
// `migratedFrom` is set whenever the id changed.
export function resolveModelId(modelId: string): { model: string; migratedFrom?: string } {
  if (isValidModelId(modelId)) return { model: modelId }
  return { model: currentModelId(modelId) ?? DEFAULT_CHAT_MODEL, migratedFrom: modelId }
}

// The effort to run a turn at: the requested one if this model offers it, else the model's
// default — the same rule the composer applies. See docs/adr/0053-thinking-levels-as-model-data.md.
export function supportedEffort(caps: ModelCapabilities, effort: ThinkingEffort | undefined): ThinkingEffort | undefined {
  if (effort === undefined || !caps.thinkingLevels || caps.thinkingLevels.includes(effort)) return effort
  return defaultSettings(caps).thinkingEffort
}

export function defaultSettings(caps: ModelCapabilities): ModelSettings {
  const defaultEffort: ThinkingEffort = caps.thinkingLevels?.includes('low') === false
    ? (caps.thinkingLevels[0] ?? 'low')
    : 'low'
  return {
    ...(caps.thinking !== 'none' ? { thinkingEffort: defaultEffort } : {}),
  }
}
