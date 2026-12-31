import { batch } from "solid-js"
import { createRenderer } from "solid-js/universal"

interface HostProperties {
  [name: string]: unknown
}

interface Node {
  /** The page, except while a ref runs on a node outside it. A browser then answers with the document of the template that Solid cloned, which has no window. */
  readonly ownerDocument: typeof document
  tag?: string
  parent?: Node
  children: Node[]
  readonly childNodes: Node[]
  readonly parentNode: Node | null
  readonly parentElement: Node | null
  /** Whether the node's ancestors reach a mount's `root`, which stands in for the document. */
  readonly isConnected: boolean
  readonly previousElementSibling: Node | null
  readonly nextSibling: Node | null
  readonly previousSibling: Node | null
  /** A focused control matches `:focus-visible` when it takes text, or when a test states that the keyboard reached it with `properties.focusVisible`. */
  matches(selector: string): boolean
  contains(other: Node | null): boolean
  insertBefore(child: Node, before: Node | null): Node
  before(child: Node): void
  removeChild(child: Node): Node
  readonly lastChild: Node | undefined
  readonly nodeType: number
  readonly nodeName: string
  nodeValue: string | null
  /** Edits a text node as a browser does, where a selection keeps its place outside the edited span; lists each edit under `properties.edits`. */
  replaceData(offset: number, count: number, data: string): void
  readonly textContent: string
  innerHTML: string
  readonly content: Node
  readonly attributes: readonly { readonly name: string; readonly value: string }[]
  getAttributeNames(): string[]
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  isEqualNode(other: Node): boolean
  append(child: Node | string): void
  replaceWith(child: Node): void
  text?: string
  properties: HostProperties
  inert: boolean
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Unbounded unless a fixture narrows it, so text measured against it always fits. */
  clientWidth: number
  readonly scrollWidth: number
  classList: { toggle(name: string, enabled: boolean): void; remove(name: string): void }
  offsetHeight: number
  /** The layout offset that a test states, which no animation moves. */
  readonly offsetTop: number
  style: { height: string; setProperty(name: string, value: string): void; removeProperty(name: string): string }
  /** Moves focus here, calls `onFocus`, and sends `focusout` for the control that had it and `focusin` to the document when focus was elsewhere, as a browser fires each once; records the options under `properties.focusOptions`. */
  focus(options?: FocusOptions): void
  /** Leaves focus with nothing, as a browser does; counts each call under `properties.blurs`. */
  blur(): void
  click(): void
  /** Records the caret or selection under `properties.selection`. */
  setSelectionRange(start: number, end: number): void
  /** Selects a field's text, as an input that opens for editing asks; records the request under `properties.textSelected`. */
  select(): void
  /** Accepted, because a test sends every pointer event to the element that captures it. */
  setPointerCapture(pointerId: number): void
  /** The one DOM method components call on a ref; records the request under `properties.scrolledIntoView`. */
  scrollIntoView(options?: boolean | ScrollIntoViewOptions): void
  /** The transitions that a test states under `properties.animations`, as a browser lists those that run on the element; none run otherwise. */
  getAnimations(): readonly { readonly finished: Promise<unknown> }[]
  /** A dialog's modal opening and closing; records the state under `properties.modal`. */
  showModal(): void
  close(): void
  scrollTo(options: { top: number }): void
  scrollBy(options: { top: number }): void
  remove(): void
  replaceChildren(): void
  insertAdjacentHTML(position: "beforeend", html: string): void
  /** The `data-*` properties by their camel-cased names, as an element's `dataset` reads them. */
  readonly dataset: { [name: string]: string }
  querySelector(selector: string): Node | null
  /** Answers the selectors the transcript and menu controls measure. */
  querySelectorAll(selector: string): Node[]
  closest(selector: string): Node | null
  getBoundingClientRect(): { top: number; bottom: number; height: number; width: number; left: number; right: number }
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  /** Calls each listener of `type` with `event`, such as a touch event's `{ touches }`. */
  dispatch(type: string, event?: FixtureEvent): void
}

let frameId = 0
const frames = new Map<number, FrameRequestCallback>()
/** A stand-in DOM event: the fields a test sets, such as a key, a pointer position, or `preventDefault`. */
export type FixtureEvent = { readonly [field: string]: unknown }

/** Gives hand-built element trees a DOM-style element boundary without parsing markup. */
export function MemoryElement() {
  // The host assigns this prototype only to element nodes.
}
let activeElement: Node | null = null
interface ChildRecord { readonly target: Node; readonly addedNodes: readonly Node[]; readonly removedNodes: readonly Node[]; readonly nextSibling: Node | null; readonly previousSibling: Node | null }
class ChildListObserver {
  private root: Node | undefined
  private records: ChildRecord[] = []
  constructor(private readonly callback: (records: readonly ChildRecord[]) => void) {}
  observe(root: Node) { this.root = root; childListObservers.add(this) }
  disconnect() { childListObservers.delete(this) }
  record(record: ChildRecord) {
    if (!this.root?.contains(record.target)) return
    if (this.records.push(record) > 1) return
    queueMicrotask(() => { const records = this.records; this.records = []; if (childListObservers.has(this)) this.callback(records) })
  }
}
const childListObservers = new Set<ChildListObserver>()
/** Puts a node before `before`, or last, as a browser does: observers hear it. */
function attach(parent: Node, node: Node, before?: Node | null): void {
  detach(node)
  const index = before ? parent.children.indexOf(before) : parent.children.length
  const record = { target: parent, addedNodes: [node], removedNodes: [], nextSibling: parent.children[index] ?? null, previousSibling: parent.children[index - 1] ?? null }
  parent.children.splice(index, 0, node)
  node.parent = parent
  for (const observer of childListObservers) observer.record(record)
}
/** Leaves the focus with nothing. The control that had it hears `focusout` first, then its ancestors and the page. */
function loseFocus(): void {
  const target = activeElement
  if (target === null) return
  activeElement = null
  for (let node: Node | undefined = target; node; node = node.parent) node.dispatch("focusout", { target })
  document.dispatch("focusout", { target })
}
/** Takes a node out of its parent as a browser does: observers hear it, and the focus inside it is lost. */
function detach(node: Node): void {
  const parent = node.parent
  if (parent === undefined) return
  const index = parent.children.indexOf(node)
  const record = { target: parent, addedNodes: [], removedNodes: [node], nextSibling: parent.children[index + 1] ?? null, previousSibling: parent.children[index - 1] ?? null }
  const focused = activeElement !== null && node.contains(activeElement)
  parent.children.splice(index, 1)
  node.parent = undefined
  if (focused) loseFocus()
  for (const observer of childListObservers) observer.record(record)
}
const observers = new Set<{ resize(): void }>()
/** Tells every connected ResizeObserver that a size it watches changed. */
export function resizeElements(): void { for (const observer of observers) observer.resize() }
const documentListeners = new Map<string, Set<(event: FixtureEvent) => void>>()
class MemoryRange {
  startContainer?: Node
  endContainer?: Node
  startOffset = 0
  endOffset = 0
  setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset }
  setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset }
  getClientRects() { return this.startContainer ? [this.startContainer.getBoundingClientRect()] : [] }
}

const document = {
  createTreeWalker(root: Node) {
    const text = nodes(root).filter(node => node.nodeType === 3).values()
    return { nextNode: () => text.next().value }
  },
  createRange: () => new MemoryRange(),
  get activeElement() { return activeElement },
  set activeElement(value: Node | null) { activeElement = value },
  get body() { return body },
  addEventListener(type: string, listener: (event: FixtureEvent) => void) {
    const listeners = documentListeners.get(type) ?? new Set()
    listeners.add(listener)
    documentListeners.set(type, listeners)
  },
  removeEventListener(type: string, listener: (event: FixtureEvent) => void) { documentListeners.get(type)?.delete(listener) },
  dispatch(type: string, event: FixtureEvent) { for (const listener of documentListeners.get(type) ?? []) listener(event) },
  /** A canvas whose text is 8 pixels per character, for components that measure text. */
  createElement: (tag: string) => tag === "canvas"
    ? { getContext: () => ({ font: "", measureText: (text: string) => ({ width: [...text].length * 8 }) }) }
    : createNode(tag),
  defaultView: {
    MutationObserver: ChildListObserver,
    getComputedStyle: () => ({ font: "13px monospace", gap: "6", minWidth: "auto" }),
    ResizeObserver: class {
      constructor(private readonly callback: (entries: readonly { readonly target: Node }[]) => void) {}
      observe() { observers.add(this); this.callback([]) }
      unobserve() {}
      disconnect() { observers.delete(this) }
      resize() { this.callback([]) }
    },
    requestAnimationFrame(callback: FrameRequestCallback) {
      // OpenTUI installs process-global frame hooks that survive renderer disposal.
      // This document owns its browser frames independently of terminal tests.
      const id = ++frameId
      frames.set(id, callback)
      queueMicrotask(() => {
        const run = frames.get(id)
        frames.delete(id)
        run?.(0)
      })
      return id
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  },
}

let refsRunning = 0
// SAFETY: only a ref on a node outside the page reads this document.
// oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a template's document has no window, which the page's type leaves out
const templateDocument = Object.defineProperty(Object.create(document), "defaultView", { value: null }) as typeof document
/** A click that reaches the control's ancestors until a handler stops it, as a browser's does; `click` calls the control alone. */
export function tap(control: Node): void {
  const reach = (node: Node | undefined): void => {
    if (!node) return
    let stopped = false
    const handler = node.properties.onClick
    if (typeof handler === "function") handler({ target: control, currentTarget: node, stopPropagation() { stopped = true } })
    if (!stopped) reach(node.parent)
  }
  reach(control)
}

function createNode(tag: string | undefined, text?: string): Node {
  const listeners = new Map<string, Set<(event?: FixtureEvent) => void>>()
  const attributes = new Map<string, string>()
  const created: Node = {
    get ownerDocument() { return refsRunning > 0 && !created.isConnected ? templateDocument : document },
    get inert() { return this.properties.inert === true },
    set inert(value: boolean) { this.properties.inert = value },
    children: [], properties: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, clientWidth: Number.POSITIVE_INFINITY,
    get scrollWidth() {
      created.properties.widthReads = Number(created.properties.widthReads ?? 0) + 1
      return [...textContent(created)].length * 8
    },
    get childNodes() { return created.children },
    get textContent() { return textContent(created) },
    get parentNode() { return created.parent ?? null },
    get parentElement() { return created.parent ?? null },
    get isConnected() {
      let node = created
      while (node.parent) node = node.parent
      return node.tag === "root"
    },
    get previousElementSibling() {
      const siblings = created.parent?.children
      return siblings?.slice(0, siblings.indexOf(created)).findLast(node => node.nodeType === 1) ?? null
    },
    get nextSibling() { return created.parent?.children[created.parent.children.indexOf(created) + 1] ?? null },
    get previousSibling() { return created.parent?.children[created.parent.children.indexOf(created) - 1] ?? null },
    matches(selector) {
      if (selector === ":focus-visible") return activeElement === created && (tag === "textarea" || tag === "input" || created.properties.focusVisible === true)
      return created.querySelectorAll(selector).includes(created)
    },
    contains(other) {
      for (let node = other ?? undefined; node; node = node.parent) if (node === created) return true
      return false
    },
    insertBefore(child, before) {
      attach(created, child, before)
      return child
    },
    removeChild(child) { child.remove(); return child },
    before(child) { created.parent?.insertBefore(child, created) },
    get lastChild() { return created.children.at(-1) },
    get nodeType() { return tag === undefined ? 3 : 1 },
    get nodeName() { return tag ?? "#text" },
    get nodeValue() { return typeof created.properties.innerHTML === "string" ? created.properties.innerHTML : created.text ?? null },
    set nodeValue(value) { created.replaceData(0, (created.nodeValue ?? "").length, value ?? "") },
    replaceData(offset, count, data) {
      const before = created.nodeValue ?? ""
      const value = before.slice(0, offset) + data + before.slice(offset + count)
      created.properties.edits = [...(Array.isArray(created.properties.edits) ? created.properties.edits : []), [offset, count, data]]
      if (typeof created.properties.innerHTML === "string") created.properties.innerHTML = value
      else created.text = value
    },
    get content() { return created },
    get attributes() { return [...attributes].map(([name, value]) => ({ name, value })) },
    getAttributeNames: () => [...attributes.keys()],
    getAttribute(name) {
      // The renderer keeps a component's attributes as properties.
      const rendered = created.properties[name]
      return attributes.get(name) ?? (typeof rendered === "string" || typeof rendered === "boolean" ? String(rendered) : null)
    },
    hasAttribute: (name) => attributes.has(name),
    setAttribute(name, value) { attributes.set(name, value) },
    removeAttribute(name) { attributes.delete(name) },
    get innerHTML() { return textContent(created) },
    set innerHTML(html) {
      created.replaceChildren()
      if (html !== "") created.insertAdjacentHTML("beforeend", html)
    },
    isEqualNode(other) {
      return created.nodeName === other.nodeName && created.nodeValue === other.nodeValue
        && created.attributes.length === other.attributes.length
        && created.attributes.every(({ name, value }) => other.getAttribute(name) === value)
        && created.children.length === other.children.length
        && created.children.every((child, index) => child.isEqualNode(other.children[index]!))
    },
    append(added) {
      attach(created, typeof added === "string" ? createNode(undefined, added) : added)
    },
    replaceWith(child) {
      if (created.parent === undefined) return
      attach(created.parent, child, created)
      detach(created)
    },
    remove() { detach(created) },
    replaceChildren() {
      while (created.lastChild) created.lastChild.remove()
    },
    insertAdjacentHTML(_position, html) {
      // Markup stays opaque in this host; the browser owns its parsed element tree.
      const child = createNode(undefined)
      child.properties.innerHTML = html
      attach(created, child)
    },
    classList: {
      remove(name) { created.classList.toggle(name, false) },
      toggle(name, enabled) {
        const classes = new Set(typeof created.properties.class === "string" ? created.properties.class.split(" ") : [])
        if (enabled) classes.add(name)
        else classes.delete(name)
        created.properties.class = [...classes].join(" ")
      },
    },
    get offsetTop() { return typeof created.properties.offsetTop === "number" ? created.properties.offsetTop : 0 },
    get offsetHeight() { return created.getBoundingClientRect().height },
    set offsetHeight(height) { created.properties.rectHeight = height },
    style: {
      height: "",
      setProperty(name, value) { created.properties[`style:${name}`] = value },
      removeProperty(name) {
        const previous = created.properties[`style:${name}`]
        delete created.properties[`style:${name}`]
        return typeof previous === "string" ? previous : ""
      },
    },
    focus(options) {
      created.properties.focusOptions = options
      created.properties.focused = true
      if (document.activeElement === created) return
      loseFocus()
      document.activeElement = created
      const handler = created.properties.onFocus
      if (typeof handler === "function") handler({ target: created, currentTarget: created })
      document.dispatch("focusin", { target: created })
    },
    blur() {
      created.properties.blurs = Number(created.properties.blurs ?? 0) + 1
      if (document.activeElement === created) loseFocus()
    },
    click() {
      let stopped = false
      created.dispatch("click", { target: created, currentTarget: created, preventDefault() {}, stopImmediatePropagation() { stopped = true } })
      const handler = created.properties.onClick
      if (!stopped && typeof handler === "function") handler({ target: created, currentTarget: created })
    },
    setPointerCapture() {},
    select() { created.properties.textSelected = true },
    scrollIntoView(options) { created.properties.scrolledIntoView = options },
    getAnimations() { return Array.isArray(created.properties.animations) ? created.properties.animations : [] },
    setSelectionRange(start, end) { created.properties.selection = [start, end] },
    showModal() { created.properties.modal = true },
    close() { created.properties.modal = false },
    scrollTo(options) { created.scrollTop = options.top },
    scrollBy(options) { created.scrollTop += options.top },
    get dataset() {
      const property = (name: string | symbol) => `data-${String(name).replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`
      return new Proxy<Node["dataset"]>(Object.fromEntries(Object.entries(created.properties).flatMap(([name, value]) => name.startsWith("data-") && value != null
        ? [[name.slice(5).replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase()), String(value)]]
        : [])), {
        set(_values, name, value) { created.properties[property(name)] = value; return true },
        deleteProperty(_values, name) { return Reflect.deleteProperty(created.properties, property(name)) },
      })
    },
    querySelector(selector) {
      if (selector === ".disclosure") return nodes(created).find(node => String(node.properties.class).split(" ").includes("disclosure")) ?? null
      if (selector === "[data-expansion-pending]") return nodes(created).find(node => node.dataset.expansionPending === "true") ?? null
      if (selector === ":scope > .tool-body") return created.children.find(node => node.properties.class === "tool-body") ?? null
      const block = /^\[data-find-block="(.*)"\]$/.exec(selector)
      if (block) return nodes(created).find(node => node.dataset.findBlock === block[1]) ?? null
      const watch = /^\[data-watch-tool="(.*)"\]$/.exec(selector)
      if (watch !== null) return nodes(created).find(node => node.properties["data-watch-tool"] === watch[1]) ?? null
      if (selector === 'button[aria-label="Close"]') return nodes(created).find(node => node.tag === "button" && node.properties["aria-label"] === "Close") ?? null
      if (selector === "[data-autofocus]") return nodes(created).find(node => node.properties["data-autofocus"] !== undefined) ?? null
      if (selector === '[data-active="true"]') return nodes(created).find((node) => node.properties["data-active"] === true) ?? null
      const row = /^\.row\[data-block="(.*)"\]$/.exec(selector)
      if (row !== null) return created.querySelectorAll(".row[data-block]").find((node) => node.properties["data-block"] === row[1]) ?? null
      return null
    },
    querySelectorAll(selector) {
      if (selector.startsWith("a[href], button:not([disabled])")) return nodes(created).filter(node =>
        !node.properties.disabled && (node.tag === "button" || node.tag === "input" || node.tag === "textarea" || node.properties.tabIndex === 0))
      if (selector === '[role="option"]') return nodes(created).filter(node => node.properties.role === "option")
      if (selector === '[role="menuitem"]') return nodes(created).filter(node => node.properties.role === "menuitem")
      if (selector === "[data-input-focus]") return nodes(created).filter(node => node !== created && node.dataset.inputFocus !== undefined)
      if (selector === "[data-watch-tool]") return nodes(created).filter(node => typeof node.properties["data-watch-tool"] === "string")
      if (selector === ".timed-block > .tool, .tool-group > .tool-head, .tool-group > .group-body > *") return nodes(created).filter(node => {
        const has = (owner: Node | undefined, name: string) => String(owner?.properties.class ?? "").split(" ").includes(name)
        return node.tag !== undefined && (has(node, "tool") && has(node.parent, "timed-block") || has(node, "tool-head") && has(node.parent, "tool-group") || (has(node.parent, "group-body") && has(node.parent?.parent, "tool-group")))
      })
      const hasClass = (node: Node, name: string) => String(node.properties.class ?? "").split(" ").includes(name)
      if (selector === ".diff-file-header, .diff-line") return nodes(created).filter(node => hasClass(node, "diff-file-header") || hasClass(node, "diff-line"))
      if (selector === ":scope > .tool-head") return created.children.filter(node => hasClass(node, "tool-head"))
      if (selector === ".group-body > .open") return nodes(created).filter(node => node.parent !== undefined && hasClass(node.parent, "group-body")
        && typeof node.properties.classList === "object" && node.properties.classList !== null && "open" in node.properties.classList && node.properties.classList.open === true)
      if (selector !== ".row[data-block]") throw new Error(`Unsupported selector: ${selector}`)
      return nodes(created).filter((node) => node !== created && typeof node.properties["data-block"] === "string"
        && typeof node.properties.class === "string" && node.properties.class.split(" ").includes("row"))
    },
    closest(selector) {
      const classes = selector.split(",").map(value => value.trim().replace(/^\./, ""))
      for (let node: Node | undefined = created; node; node = node.parent) {
        if (selector === "[inert]" && node.properties.inert === true) return node
        if (selector === "[hidden]" && node.properties.hidden === true) return node
        if (selector === '[role="dialog"]' && node.properties.role === "dialog") return node
        if (selector === "[aria-expanded]" && node.properties["aria-expanded"] !== undefined) return node
        const own = typeof node.properties.class === "string" ? node.properties.class.split(" ") : []
        if (classes.some(name => own.includes(name))) return node
      }
      return null
    },
    getBoundingClientRect() {
      const top = typeof created.properties.rectTop === "number" ? created.properties.rectTop : 0
      const height = typeof created.properties.rectHeight === "number" ? created.properties.rectHeight : created.tag === "section" ? 1 : 0
      const width = typeof created.properties.rectWidth === "number" ? created.properties.rectWidth : created.scrollWidth
      return { top, bottom: top + height, height, width, left: 0, right: width }
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener) },
    dispatch(type, event) { for (const listener of listeners.get(type) ?? []) listener(event) },
    ...(tag === undefined ? {} : { tag }), ...(text === undefined ? {} : { text }),
  }
  if (tag !== undefined) Object.setPrototypeOf(created, MemoryElement.prototype)
  return created
}

/** Holds what a component adds to the page itself, outside its mount. */
const body = createNode("body")

const renderer = createRenderer<Node>({
  createElement: (tag) => createNode(tag),
  createTextNode: (text) => createNode(undefined, text),
  replaceText: (node, text) => { node.text = text },
  setProperty: (node, name, value) => {
    if (name === "innerHTML" && typeof value === "string") node.innerHTML = value
    else node.properties[name] = value
  },
  insertNode: attach,
  removeNode(_parent, node) { detach(node) },
  isTextNode: (node) => node.text !== undefined,
  getParentNode: (node) => node.parent,
  getFirstChild: (node) => node.children[0],
  getNextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
})

/** An in-memory host for real Solid component updates, without a browser. The
 *  JSX that `solid-transform.ts` compiles imports these names from this file.
 *  @externalHost */
export const {
  createElement, createTextNode, insertNode, insert, spread,
  setProp, mergeProps, effect, memo, createComponent,
} = renderer

/** Runs a ref, as the renderer does. Its effects wait until it returns, as in a page's mount.
 *  @externalHost */
export const use: typeof renderer.use = (ref, element, argument) => batch(() => {
  refsRunning++
  try { return renderer.use(ref, element, argument) } finally { refsRunning-- }
})

export function nodes(root: Node): Node[] {
  const found: Node[] = []
  const visit = (node: Node): void => { found.push(node); for (const child of node.children) visit(child) }
  visit(root)
  return found
}

export function textContent(root: Node): string {
  return `${root.text ?? ""}${typeof root.properties.innerHTML === "string" ? root.properties.innerHTML : ""}${root.children.map(textContent).join("")}`
}

/** Presses a key on a focused control: its own listeners hear the key first, and Enter or Space then clicks it, as in a browser.
 *  `held` is a repeat of a key that is still down. */
export function pressKey(node: Pick<Node, "dispatch" | "click">, key: string, held = false): void {
  let stopped = false
  const event = { key, repeat: held, target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { stopped = true } }
  node.dispatch("keydown", event)
  if (!stopped && (key === "Enter" || key === " ")) node.click()
  if (!held) node.dispatch("keyup", event)
}

/** Runs `mount` on a device whose main pointer is `pointer`, for a surface that asks once, as it mounts. */
export function withPointer(pointer: "fine" | "coarse", mount: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "matchMedia")
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: (query: string) => ({ matches: query === `(pointer: ${pointer})` }) })
  try { mount() } finally {
    if (previous) Object.defineProperty(globalThis, "matchMedia", previous)
    else Reflect.deleteProperty(globalThis, "matchMedia")
  }
}
