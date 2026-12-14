/**
 * Browser state a kind's page needs before it will run (common/kinds.js, `browserState`). ARTEX's page keeps its session in localStorage and
 * sends the browser to its sign-in page when the key is missing. The workspace frame is same-origin with the shell, so the shell can write it.
 * What is written is a placeholder, never a credential: the gateway swaps the real session in on every request it proxies.
 */
export interface BrowserState { localStorage?: Record<string, string> }

/** Keys of the placeholder this module wrote: they are removed when the active sandbox's kind needs none, so another kind's page never sees them. */
export interface Bridged { keys: string[] }

/**
 * Make `store` hold exactly what the active kind wants: write its keys, and remove the ones an earlier kind left. Returns whether anything
 * changed, which is when a frame that already loaded must be reloaded (it ran, and signed itself out, without the key).
 */
export function syncBrowserState(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, want: BrowserState | null, bridged: Bridged): boolean {
  const entries = Object.entries(want?.localStorage ?? {});
  let changed = false;
  for (const [key, value] of entries) {
    if (store.getItem(key) !== value) { store.setItem(key, value); changed = true; }
  }
  const keep = new Set(entries.map(([key]) => key));
  for (const key of bridged.keys) {
    if (!keep.has(key) && store.getItem(key) !== null) { store.removeItem(key); changed = true; }
  }
  bridged.keys = [...keep];
  return changed;
}
