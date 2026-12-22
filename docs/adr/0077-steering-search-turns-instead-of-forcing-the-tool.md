# 0077. Steering Search turns instead of forcing the tool

## Status

Accepted. Supersedes `0058-forcing-a-tool-without-toolchoice.md`.

## Context

A Search turn must call `search_history`. Forced `toolChoice` is the only place Chatrock forces a tool. Current Claude models (Opus 5.6, Sonnet 5.6, Fable 5.2) reject it. ADR 0058's fallback offers them only the forced tool, but on Opus 5.6 and Sonnet 5.6 that fails with a 400 in any chat that holds signed thinking, because the thinking is bound to the tool list it was produced under. Even when it is accepted, the fallback called the tool on only 4 of 10 off-topic prompts. Anthropic offers no replacement for forced tool choice. Frameworks fall back to `auto` and steer with the prompt.

## Decision

No request sends a forced `toolChoice`. A Search turn offers the full tool list (ToolContext.searchScope still adds `search_history` when search is off) and appends one line, `SEARCH_TURN_INSTRUCTION` in `lib/search.ts`, to the live user turn in `ws/sendMessage.ts`. The stored turn stays as the user wrote it. The `forcedToolChoice` capability and `forceToolName` plumbing are removed.

## Consequences

Every model gets the same request shape, and thinking stays at the requested level on round 0. Measured live: 10 of 10 calls on every model, including off-topic prompts at low and high effort. The probe's `search_steered_*` probes check this on each model upgrade. The call is steered, not guaranteed. A model that ignores the line answers without searching, but the turn does not fail. The next turn replays the user message without the line, so one cache prefix misses once.

Alternatives rejected:

- **App-written tool call** (a structured-output side call writes the query, the app runs the search and appends the tool call and its result). It guarantees the call, but it adds a second model call and a second code path for steered models. Steering already reached 10 of 10.
- **Keeping forced `toolChoice` for models that accept it.** It adds a second path for no measured gain, and thinking has to be off on that round.
- **Narrowing the tool list (ADR 0058).** It invalidates signed thinking on Opus 5.6 and Sonnet 5.6.
