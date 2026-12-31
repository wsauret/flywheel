import assert from "node:assert/strict"

/** Replaces the page's document until `restore`, and records each element that the mount creates. */
export function exitDocument() {
  const names = ["document", "HTMLElement"] as const
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  class Element extends EventTarget {
    textContent = ""
    parent: Element | undefined
    removed = false
    append(...children: unknown[]) { for (const child of children) if (child instanceof Element) child.parent = this }
    remove() { this.removed = true }
    get shown(): boolean { return !this.removed && this.parent?.shown !== false }
    setAttribute() {}
    focus() {}
  }
  const elements: Element[] = []
  const doc = Object.assign(new EventTarget(), {
    createElement() { const node = new Element(); elements.push(node); return node },
  })
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc })
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Element })
  return { elements, restore() {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  } }
}

export async function waitUntil(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) await Bun.sleep(1)
  assert.ok(condition(), "the condition never held")
}
