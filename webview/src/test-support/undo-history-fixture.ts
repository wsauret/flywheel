/** The part of a page that empties the undo history, and how many times a frame left it. */
export function frameHost() {
  let removed = 0
  return {
    page: { createElement: () => ({ remove() { removed += 1 } }), body: { append() {} } },
    cleared: () => removed,
  }
}

/** Installs that page as `document` for a mount that has none. */
export function installFrameHost() {
  const host = frameHost()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "document", { configurable: true, value: host.page })
  return {
    cleared: host.cleared,
    restore() {
      if (previous) Object.defineProperty(globalThis, "document", previous)
      else Reflect.deleteProperty(globalThis, "document")
    },
  }
}
