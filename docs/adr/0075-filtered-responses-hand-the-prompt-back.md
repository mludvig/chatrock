# 0075: Filtered responses hand the prompt back

## Status

Accepted.

## Context

A model can stop with `content_filtered` (its own safety classifier) or
`guardrail_intervened` (a Bedrock guardrail) and return no content. Fable 5.2
does this reproducibly, for example when a follow-up asks for something that
only its hidden thinking held. The stop reason was already stored on the turn
(ADR 0069), but the bubble stayed empty with no explanation.

## Decision

A bubble whose stop reason is either value shows a notice: a safety filter
stopped the response, and the user can reword the prompt, switch model or send
it again. When a live turn in the open chat ends that way, the app puts the
prompt and its attachments back in the composer through the same path as the
Edit button, so sending creates a sibling of the original prompt. It does so
only if the composer is empty and no edit is in progress. After a reload the
notice offers an "Edit prompt" button instead of refilling on its own.
A `ContentFiltered` CloudWatch metric, per model, counts these stops from the
`llm_call` log line.

## Consequences

The user learns why there is no answer and has the prompt ready to change.
Rejected: retrying automatically without the replayed thinking, and falling back
to another model automatically. Both work around a safety filter on the user's
behalf, add cost, and the retry only helps one known trigger. Switching model
remains the user's choice.
