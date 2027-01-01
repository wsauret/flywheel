import { createEffect, createRenderEffect, on, onCleanup, untrack } from "solid-js"
import { FOCUSABLE, focusUnconfirmed, holdFocus } from "../controls/row-focus.js"

interface Overlay {
  /** The overlay's own child of the page. */
  readonly layer: HTMLElement
  /** The control that gets the focus back, or the one that stands in for it. */
  previous: ReturnType<typeof holdFocus>
  /** A modal overlay isolates the page. A docked panel stands beside it. */
  modal: boolean
}

// A notification can dismiss a sheet below an unrelated confirmation.
// Only the top modal overlay may release the page or move focus. A docked panel
// covers nothing, also when the page's order puts it after a sheet.
const stacks = new WeakMap<HTMLElement, Overlay[]>()
const isolated = new WeakSet<HTMLElement>()

/** Leaves only the top modal overlay of `stack` in reach. */
function isolate(parent: HTMLElement, stack: readonly Overlay[]) {
  const top = stack.findLast(({ modal }) => modal)?.layer
  for (const child of parent.children) {
    if (!(child instanceof HTMLElement)) continue
    if (!top || child === top) {
      if (isolated.delete(child)) child.inert = false
    } else if (!child.inert) {
      isolated.add(child)
      child.inert = true
    }
  }
}

function enterOverlay(element: HTMLElement, modal: boolean) {
  const layer = element.closest<HTMLElement>(".scrim, .workspace-panel")
  const parent = layer?.parentElement
  if (!layer || !parent) return
  const page = element.ownerDocument
  const stack = stacks.get(parent) ?? []
  stacks.set(parent, stack)
  const focused = () => holdFocus(page.activeElement instanceof HTMLElement && page.activeElement !== page.body ? page.activeElement : undefined)
  const entry: Overlay = { layer, previous: focused(), modal }
  // The page's order is the order on the screen. Settings returns to it under a destination that opened from it.
  const order = [...parent.children]
  const place = stack.findIndex((other) => order.indexOf(other.layer) > order.indexOf(layer))
  stack.splice(place < 0 ? stack.length : place, 0, entry)
  isolate(parent, stack)
  /** The control that has the focus now gets it back later. */
  const reopened = () => {
    entry.previous.release()
    entry.previous = focused()
  }
  const above = () => stack.slice(stack.indexOf(entry) + 1)
  const covered = () => above().some((other) => other.modal)
  return {
    covered,
    reopened,
    /** States the form before any overlay acts on it, because one change of the page's width can change several. */
    setModal(next: boolean) { entry.modal = next },
    applyModal() {
      if (entry.modal && !covered() && !element.contains(page.activeElement)) reopened()
      isolate(parent, stack)
    },
    leave() {
      const later = above()
      const underModal = covered()
      const hadFocus = element.contains(page.activeElement)
        || (entry.modal && !later.some((other) => other.layer.contains(page.activeElement)))
      stack.splice(stack.indexOf(entry), 1)
      isolate(parent, stack)
      const { element: opener, unconfirmed } = entry.previous.focus
      // An overlay that this one opened would return to a control that leaves now.
      const heir = later.find(({ previous: { focus } }) => !focus.element?.isConnected || element.contains(focus.element))
      heir?.previous.release()
      if (heir) heir.previous = entry.previous
      else entry.previous.release()
      if (underModal || !hadFocus || !opener?.isConnected || opener.closest("[inert]")) return
      if (unconfirmed) focusUnconfirmed(opener)
      // The reader can scroll the page beside a docked panel, so its close moves the focus and not the page.
      else opener.focus({ preventScroll: !entry.modal })
    },
  }
}

/** Isolates an overlay from the page, keeps keyboard focus inside it while it
 *  is open, and gives focus back when it closes.
 *
 *  Focus trapping alone does not remove background controls from assistive
 *  technology. Every sibling of the overlay becomes inert for the same
 *  lifetime, with prior inert state restored for nested overlays.
 *
 *  While `modal` is false the overlay is a panel beside the page: it takes the
 *  focus as it opens and traps nothing. A change of `modal` leaves the focus
 *  that is inside where it is. A panel that `takes` answers false for as it
 *  opens leaves the focus with the page, and a modal overlay takes it last.
 *
 *  `subject` names what the overlay shows. A control of the page that gives it
 *  another one opens it again: the overlay takes the focus as it `takes` it on
 *  opening, and gives it back to that control. */
export function trapFocus(root: () => HTMLElement | undefined, modal: () => boolean = () => true, takes: () => boolean = () => true, subject: () => string | undefined = () => undefined): void {
  let lastFocus: HTMLElement | undefined
  createEffect(on(root, element => {
    if (!element) return
    const overlay = enterOverlay(element, untrack(modal))
    const focusables = () => [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const takeFocus = () => {
      if (overlay?.covered() || element.contains(document.activeElement)) return
      const initial = lastFocus && element.contains(lastFocus) ? lastFocus : element.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0] ?? element
      initial.focus({ preventScroll: lastFocus !== undefined })
    }
    const remember = (event: FocusEvent) => { if (event.target instanceof HTMLElement) lastFocus = event.target }
    element.addEventListener("focusin", remember)
    // A sheet that returns with a reload gives way to the control that had the
    // focus there, which the page finds as soon as the sheet stands in it.
    let entered = true
    onCleanup(() => { entered = false })
    if (takes()) takeFocus()
    else queueMicrotask(() => { if (entered && untrack(modal)) takeFocus() })
    createEffect(on(subject, () => {
      const { activeElement } = document
      // A control that already left the page, or that a press never focused, cannot get the focus back.
      if (!takes() || overlay?.covered() || activeElement === null || activeElement === document.body || element.contains(activeElement)) return
      overlay?.reopened()
      lastFocus = undefined
      takeFocus()
    }, { defer: true }))
    // Render effects run before every effect, so each overlay below reads the new form of the others.
    createRenderEffect(on(modal, (next) => overlay?.setModal(next), { defer: true }))
    createEffect(on(modal, (next) => {
      overlay?.applyModal()
      if (next) takeFocus()
    }, { defer: true }))

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || !untrack(modal)) return
      const items = focusables()
      const first = items[0]
      const last = items.at(-1)
      if (!first || !last) {
        event.preventDefault()
        return
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    element.addEventListener("keydown", onKeyDown)
    onCleanup(() => {
      element.removeEventListener("keydown", onKeyDown)
      element.removeEventListener("focusin", remember)
      overlay?.leave()
    })
  }))
}
