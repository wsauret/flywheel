import { createElement, MemoryElement, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"
import { frameHost } from "../../test-support/undo-history-fixture.js"

type PageListener = (event: FixtureEvent) => void

/** Installs the parts of a browser page that a mounted composer reaches, until
 *  `restore`. With `touch`, the primary pointer is coarse, as on a phone. With
 *  `storage`, the page's local storage reads and writes that map. */
export function installComposerPage(options: { readonly touch?: boolean | undefined; readonly storage?: Map<string, string> | undefined } = {}) {
  /** The listeners that hear a key on its way down to its control. */
  const captures = new Set<PageListener>()
  const frames = frameHost()
  // The memory host sends focus changes to its own document.
  const memory = createElement("root").ownerDocument
  const { storage } = options
  class Observer { observe() {} disconnect() {} }
  const globals = {
    document: {
      ...frames.page,
      addEventListener(type: string, listener: PageListener, capture?: boolean) {
        if (type === "focusin") memory.addEventListener(type, listener)
        else if (type === "keydown" && capture) captures.add(listener)
      },
      removeEventListener(type: string, listener: PageListener) {
        if (type === "focusin") memory.removeEventListener(type, listener)
        else if (type === "keydown") captures.delete(listener)
      },
    },
    // Composer tests have no layout engine; the height publisher's own tests drive resize delivery.
    ResizeObserver: Observer,
    MutationObserver: Observer,
    // The transcript measures the sent messages that history reads.
    getComputedStyle: () => ({ lineHeight: "20" }),
    matchMedia: (query: string) => ({ matches: query === (options.touch ? "(pointer: coarse)" : "(pointer: fine)") }),
    ...(storage === undefined ? {} : { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) }, removeItem: (key: string) => { storage.delete(key) } } }),
  }
  const previous = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return {
    captures, frames,
    restore() {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

/** Presses a key while the page body has the keyboard. With `taken`, a
 *  document listener acted on the key first and prevented its default. */
export function pressPageKey(pressed: string, taken = false): void {
  const previousElement = Object.getOwnPropertyDescriptor(globalThis, "Element")
  Object.defineProperty(globalThis, "Element", { configurable: true, value: MemoryElement })
  try {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: pressed, ctrlKey: false, metaKey: false, altKey: false, isComposing: false })
    if (taken) event.preventDefault()
    globalThis.dispatchEvent(event)
  } finally {
    if (previousElement) Object.defineProperty(globalThis, "Element", previousElement)
    else Reflect.deleteProperty(globalThis, "Element")
  }
}
