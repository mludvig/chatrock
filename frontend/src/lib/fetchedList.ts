/**
 * Reconciles a fetched list (chats, projects, …) with the store, which may have changed while
 * the request was in flight. `knownAtStart` is the set of ids in the store when the request
 * began. An item added locally since then (created in this tab) is kept even though the
 * response predates it; an item removed locally since then stays removed. Anything else
 * follows the server. Use it for every list the store replaces from a fetch.
 * See docs/adr/0060-reconcile-fetched-chat-list-with-local-changes.md.
 */
export function mergeFetchedList<T>(
  fetched: T[],
  current: T[],
  knownAtStart: ReadonlySet<string>,
  id: (item: T) => string,
): T[] {
  const currentIds = new Set(current.map(id))
  const fetchedIds = new Set(fetched.map(id))
  const addedLocally = current.filter(c => !knownAtStart.has(id(c)) && !fetchedIds.has(id(c)))
  const kept = fetched.filter(c => !knownAtStart.has(id(c)) || currentIds.has(id(c)))
  return [...addedLocally, ...kept]
}
