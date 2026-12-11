// A response stopped by a content filter or a guardrail instead of finishing.
// See docs/adr/0075-filtered-responses-hand-the-prompt-back.md.
export function isFilteredStop(stopReason: string | undefined): boolean {
  return stopReason === 'content_filtered' || stopReason === 'guardrail_intervened'
}
