import { createRenderEffect, on, type Accessor } from "solid-js"

/** The node members the patcher compares and replaces before an element check. */
interface PatchedNode<Child> {
  readonly nodeType: number
  readonly nodeName: string
  readonly nodeValue: string | null
  isEqualNode(other: Child): boolean
  replaceWith(other: Child): void
  /** Only a node that holds text has it. */
  replaceData?(offset: number, count: number, data: string): void
}

interface PatchedParent<Child> {
  readonly childNodes: ArrayLike<Child>
  readonly lastChild: { remove(): void } | null | undefined
  append(child: Child): void
}

/** Writes `next` into a text node and edits only the span that changed. A
 *  browser moves a selection out of the span that it edits, so the words that
 *  a person selected stay selected while text grows after them. */
export function writeText(node: Pick<PatchedNode<never>, "nodeValue" | "replaceData">, next: string): void {
  const shown = node.nodeValue ?? ""
  if (shown === next) return
  const shorter = Math.min(shown.length, next.length)
  let start = next.startsWith(shown) ? shown.length : 0
  while (start < shorter && shown[start] === next[start]) start++
  let kept = 0
  while (kept < shorter - start && shown[shown.length - 1 - kept] === next[next.length - 1 - kept]) kept++
  node.replaceData?.(start, shown.length - start - kept, next.slice(start, next.length - kept))
}

/** Keeps the nodes of `element` while the safe markup that it renders changes. The caller renders the first markup itself.
 *  `patch` pairs the nodes on screen with the new ones, by position unless the content has an identity of its own. */
export function patchMarkup(element: HTMLElement, markup: Accessor<string>, patch: (element: HTMLElement, content: DocumentFragment) => void = (shown, content) => { patchMarkdownChildren(shown, [...content.childNodes]) }): void {
  const template = element.ownerDocument.createElement("template")
  createRenderEffect(on(markup, (html) => {
    template.innerHTML = html
    patch(element, template.content)
  }, { defer: true }))
}

/** Makes `current` equal to `next` and keeps it, unless it is another kind of node. */
export function patchNode<Child extends PatchedNode<Child>>(current: Child, next: Child): void {
  if (current.isEqualNode(next)) return
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.replaceWith(next)
  } else if (current.nodeType === 3) {
    writeText(current, next.nodeValue ?? "")
  } else if (current instanceof Element && next instanceof Element) {
    for (const name of current.getAttributeNames()) {
      if (!next.hasAttribute(name)) current.removeAttribute(name)
    }
    for (const attribute of next.attributes) {
      if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value)
    }
    patchMarkdownChildren(current, [...next.childNodes])
  }
}

/** Patches parsed Markdown after a settled prefix. Compatible elements and text
 * nodes stay resident; only new syntax, removed content, and changed node kinds
 * add or remove nodes. The caller supplies detached, already-safe markup. */
export function patchMarkdownChildren<Child extends PatchedNode<Child>>(parent: PatchedParent<NoInfer<Child>>, children: readonly Child[], start = 0): void {
  let index = start
  for (const next of children) {
    const current = parent.childNodes[index++]
    if (current === undefined) parent.append(next)
    else patchNode(current, next)
  }
  while (parent.childNodes.length > index) {
    parent.lastChild?.remove()
  }
}
