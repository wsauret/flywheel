import { onCleanup, onMount } from "solid-js"

export const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** A place in the page that has the focus, or gets it back later. */
interface HeldFocus {
  element: HTMLElement | undefined
  /** The control stands in for one that left, so the person has not chosen it. */
  unconfirmed: boolean
}

// The focus of the page, and the control that each open overlay returns to.
const held = new Set<HeldFocus>()

/** Follows `element` until `release`: when its row leaves, `focus` names the
 *  neighbour's control instead. */
export function holdFocus(element: HTMLElement | undefined) {
  const focus: HeldFocus = { element, unconfirmed: false }
  held.add(focus)
  return { focus, release: () => { held.delete(focus) } }
}

/** Runs `check` after a `focusout` once the focus has its new place. A browser
 *  sends this event also for a control that it moves, and the observer of
 *  `keepRowFocus` gives that focus back in the microtask after the move, so
 *  `check` runs one microtask later. */
function onceFocusSettles(check: () => void): void {
  queueMicrotask(() => { queueMicrotask(check) })
}

/** Focuses the control that stands in for one that left. Its next action key
 *  or press only confirms it, because it was aimed at the one that left
 *  (PI-INTERACTION-299). `data-unconfirmed` marks it until then, because a
 *  browser draws no focus ring after a pointer press. Text that the person
 *  types into it confirms it too, and a person who leaves it ends this. A move
 *  of its row does not. */
export function focusUnconfirmed(target: HTMLElement): void {
  target.focus({ preventScroll: true })
  target.dataset.unconfirmed = ""
  let pressed = false
  const release = () => {
    delete target.dataset.unconfirmed
    target.removeEventListener("input", release)
    target.removeEventListener("keydown", hold, true)
    target.removeEventListener("click", hold, true)
    target.removeEventListener("keyup", lift, true)
    target.removeEventListener("focusout", left)
  }
  function left(): void {
    onceFocusSettles(() => { if (target.ownerDocument.activeElement !== target) release() })
  }
  function hold(event: KeyboardEvent | MouseEvent): void {
    if ("key" in event) {
      if (event.key !== "Enter" && event.key !== " ") return
      // A key held down since the row left repeats here and confirms nothing.
      if (!event.repeat) pressed = true
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!("key" in event) && !pressed) release()
  }
  // A browser can click a button when Space lifts, so the click is held until after that.
  function lift(): void {
    if (pressed) setTimeout(release, 0)
  }
  target.addEventListener("input", release)
  target.addEventListener("keydown", hold, true)
  target.addEventListener("click", hold, true)
  target.addEventListener("keyup", lift, true)
  target.addEventListener("focusout", left)
}

const isElement = (node: Node): node is HTMLElement => node.nodeType === 1

/** Rows of one list render one tag and one leading class. */
const kindOf = (element: HTMLElement) => `${element.nodeName} ${element.getAttribute("class")?.split(" ")[0] ?? ""}`

function controlsIn(element: HTMLElement): HTMLElement[] {
  return [...(element.matches(FOCUSABLE) ? [element] : []), ...element.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(control => !control.closest("[hidden]"))
}

const removalOf = (records: readonly MutationRecord[], node: Node) => {
  for (const record of records) for (const removed of record.removedNodes) if (removed.contains(node)) return { record, removed }
  return undefined
}

/** The nearest node on one side of a removal that is still in the page. A
 *  neighbour can leave in the same change, and the search goes on from its place. */
function neighbourOf(records: readonly MutationRecord[], record: MutationRecord, side: "nextSibling" | "previousSibling"): Node | null {
  let node = record[side]
  while (node && !node.isConnected) node = removalOf(records, node)?.record[side] ?? null
  return node
}

/** The nodes that the same change added at the place of a removal. */
function replacementsAt(records: readonly MutationRecord[], record: MutationRecord): Node[] {
  const added = new Set(records.flatMap(({ addedNodes }) => [...addedNodes]))
  const before = neighbourOf(records, record, "previousSibling")
  let first: Node | null = before ? before.nextSibling : record.target.firstChild
  for (let node = before; node && added.has(node); node = node.previousSibling) first = node
  const nodes: Node[] = []
  for (let node = first; node && added.has(node); node = node.nextSibling) nodes.push(node)
  return nodes
}

/** The control that takes the focus of `lost`. It comes from the content that
 *  replaced it, else from the next row of its kind, else from the row before,
 *  and it is the one with the same words when there is one. A control that
 *  left its row gives the focus to its nearest neighbour there, and the last
 *  row of a dialog gives it to Close, so that the dialog keeps its keys. */
function standIn(lost: HTMLElement, records: readonly MutationRecord[]): HTMLElement | undefined {
  const words = lost.textContent?.trim()
  const controlOf = (nodes: readonly Node[]) => {
    const controls = nodes.filter(isElement).flatMap(controlsIn)
    return (words && controls.find(control => control.textContent?.trim() === words)) || controls[0]
  }
  let removal = removalOf(records, lost)
  while (removal && !removal.record.target.isConnected) removal = removalOf(records, removal.record.target)
  if (!removal) return undefined
  const { record, removed } = removal
  const replacement = controlOf(replacementsAt(records, record))
  if (replacement) return replacement
  const kind = isElement(removed) ? kindOf(removed) : undefined
  const nearest = (matches: (element: HTMLElement) => boolean) => {
    for (const side of ["nextSibling", "previousSibling"] as const) {
      for (let node = neighbourOf(records, record, side); node; node = node[side]) {
        const found = isElement(node) && matches(node) ? controlOf([node]) : undefined
        if (found) return found
      }
    }
    return undefined
  }
  const neighbour = nearest(element => kindOf(element) === kind) ?? (removed === lost ? nearest(() => true) : undefined)
  if (neighbour) return neighbour
  const dialog = isElement(record.target) ? record.target.closest<HTMLElement>('[role="dialog"]') : null
  return dialog ? dialog.querySelector<HTMLElement>('button[aria-label="Close"]') ?? controlsIn(dialog)[0] : undefined
}

/** Moves the focus between the controls that are the children of a CSS grid:
 *  Up and Down to the one above and below, Left and Right to the neighbour. At
 *  an edge the focus stays. The layout answers how many columns there are. */
export function moveGridFocus(event: KeyboardEvent & { readonly currentTarget: HTMLElement }): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const cells = [...event.currentTarget.children].filter(isElement)
  const focused = event.currentTarget.ownerDocument.activeElement
  const at = focused && isElement(focused) ? cells.indexOf(focused) : -1
  if (at === -1) return
  const columns = () => cells.filter(cell => cell.offsetTop === cells[0]?.offsetTop).length
  let step: number
  switch (event.key) {
    case "ArrowLeft": step = -1; break
    case "ArrowRight": step = 1; break
    case "ArrowUp": step = -columns(); break
    case "ArrowDown": step = columns(); break
    default: return
  }
  // The key would scroll the list.
  event.preventDefault()
  cells[at + step]?.focus()
}

/** Keeps the keyboard's place in `root` when a row moves or leaves. A browser
 *  drops the focus of a node that it moves or removes, and keys then reach
 *  nothing. A moved control gets its focus back; a control that left hands it
 *  to a neighbour. A person who left the control themselves is left alone.
 *
 *  An observer runs before the next key, press or paint, and it sees every
 *  list, so no surface restores focus for its own rows. */
export function keepRowFocus(root: HTMLElement): void {
  // A ref runs before its node enters the page, while the node still belongs to a template's document, which has no window.
  onMount(() => {
    const page = root.ownerDocument
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the page names its focused elements without their HTML type
    const inRoot = (target: EventTarget | null) => target !== null && root.contains(target as Node) ? target as HTMLElement : undefined
    // A surface can take the focus as it mounts, before this listens.
    const { focus: current, release } = holdFocus(inRoot(page.activeElement))
    const nothingFocused = () => page.activeElement === null || page.activeElement === page.body
    const entered = (event: FocusEvent) => { current.element = inRoot(event.target) }
    const left = () => {
      const element = current.element
      onceFocusSettles(() => { if (current.element === element && nothingFocused()) current.element = undefined })
    }
    page.addEventListener("focusin", entered)
    page.addEventListener("focusout", left)
    const observer = new (page.defaultView!).MutationObserver(records => {
      for (const focus of held) {
        const { element } = focus
        if (element === undefined || page.activeElement === element) continue
        if (element.isConnected) {
          if (focus === current && nothingFocused() && removalOf(records, element)) element.focus({ preventScroll: true })
          continue
        }
        focus.element = standIn(element, records)
        focus.unconfirmed = true
        if (focus === current && focus.element && nothingFocused()) focusUnconfirmed(focus.element)
      }
    })
    observer.observe(root, { childList: true, subtree: true })
    onCleanup(() => {
      observer.disconnect()
      page.removeEventListener("focusin", entered)
      page.removeEventListener("focusout", left)
      release()
    })
  })
}
