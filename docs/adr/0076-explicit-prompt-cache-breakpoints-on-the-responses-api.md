# 0076: Explicit prompt-cache breakpoints on the Responses API

## Status

Accepted.

## Context

The Responses adapter sent no cache controls and relied on implicit caching.
That works on GPT-6.1 Sol/Terra, GPT-6 Luna and Kimi K3. GPT-6.2 Sol and
GPT-6.3 Astra cached nothing: probed live, they never place the automatic
breakpoint that implicit mode documents, and they leave the `instructions`
field out of the cached prefix, so a breakpoint on a short user message still
fell under the 1,024-token minimum.

## Decision

On a model with `promptCaching` other than `'none'`, `bedrockResponses.ts`
sends the system prompt as the first `developer` input message instead of
`instructions`. That message carries a `prompt_cache_breakpoint`.
`responsesTranslate.fromNeutralMessages` puts a second breakpoint on the last
`input_text` of the message at `cacheBoundaryIndex`. When that message is a
tool result with a plain-string output, the output becomes a one-part
`input_text` list so it can carry the breakpoint. A boundary message without
text gets no breakpoint, because GPT-6.x accepts breakpoints on `input_text`
only. A model with `promptCaching: 'none'` keeps the old shape.

## Consequences

All six Responses models cache the system prompt and the history, verified
live, at a user message and mid agentic loop at a tool result. That is two
breakpoints per request, under the documented limit of four cache writes.
Rejected: `prompt_cache_key` and `prompt_cache_options` on their own, which
changed nothing on 6.2 Sol and 6.3 Astra. Also rejected: keeping
`instructions` and adding only a history breakpoint, which still cached
nothing on those two models when the history was short.
