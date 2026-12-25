import type { ScreenStackNavigation } from "../app/screens/screen-stack.js"

/** Browser history in memory. A deferred one queues each traversal until
 *  `settle`, as a browser delivers its popstate after the tap's own work. A
 *  traversal past the first entry leaves the app. */
export function memoryNavigation(options: { readonly deferred?: boolean } = {}) {
  const entries: unknown[] = [null]
  let index = 0
  let left = false
  const queue: number[] = []
  const listeners = new Set<(event: { readonly state: unknown }) => void>()
  const traverse = (delta: number) => {
    const target = index + delta
    if (target < 0) { left = true; return }
    if (target >= entries.length || target === index) return
    index = target
    const event = { state: entries[index] }
    for (const listener of listeners) listener(event)
  }
  const request = (delta: number) => { if (options.deferred === true) queue.push(delta); else traverse(delta) }
  const navigation: ScreenStackNavigation = {
    get state() { return entries[index] },
    replaceState(state) { entries[index] = state },
    pushState(state) { entries.splice(++index, entries.length, state) },
    back: () => request(-1),
    forward: () => request(1),
    go: request,
    addPopStateListener(listener) { listeners.add(listener) },
    removePopStateListener(listener) { listeners.delete(listener) },
  }
  return {
    navigation,
    entries: () => [...entries],
    /** How many entries lie below the current one. */
    below: () => index,
    left: () => left,
    settle: () => { while (queue.length > 0) traverse(queue.shift()!) },
  }
}
