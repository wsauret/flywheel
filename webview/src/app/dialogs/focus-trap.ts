import { createEffect, on, onCleanup } from "solid-js"
import { FOCUSABLE, focusUnconfirmed, holdFocus } from "../controls/row-focus.js"

interface Overlay {
  readonly scrim: HTMLElement
  /** The control that gets the focus back, or the one that stands in for it. */
  previous: ReturnType<typeof holdFocus>
}

// A notification can dismiss a sheet below an unrelated confirmation.
// Only the top overlay may release the page or move focus.
const stacks = new WeakMap<HTMLElement, Overlay[]>()
const isolated = new WeakSet<HTMLElement>()

function isolate(parent: HTMLElement, top: HTMLElement | undefined) {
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

function enterOverlay(element: HTMLElement) {
  const scrim = element.closest<HTMLElement>(".scrim")
  const parent = scrim?.parentElement
  if (!scrim || !parent) return
  const stack = stacks.get(parent) ?? []
  stacks.set(parent, stack)
  const entry = { scrim, previous: holdFocus(document.activeElement instanceof HTMLElement ? document.activeElement : undefined) }
  stack.push(entry)
  isolate(parent, scrim)
  return () => {
    const index = stack.indexOf(entry)
    stack.splice(index, 1)
    const above = stack[index]
    if (above) {
      above.previous.release()
      above.previous = entry.previous
      return
    }
    isolate(parent, stack.at(-1)?.scrim)
    entry.previous.release()
    const { element: opener, unconfirmed } = entry.previous.focus
    if (!opener?.isConnected || opener.closest("[inert]")) return
    if (unconfirmed) focusUnconfirmed(opener)
    else opener.focus()
  }
}

/** Isolates an overlay from the page, keeps keyboard focus inside it while it
 *  is open, and gives focus back when it closes.
 *
 *  Focus trapping alone does not remove background controls from assistive
 *  technology. Every sibling of the overlay becomes inert for the same
 *  lifetime, with prior inert state restored for nested overlays. */
export function trapFocus(root: () => HTMLElement | undefined): void {
  let lastFocus: HTMLElement | undefined
  createEffect(on(root, element => {
    if (!element) return
    const leave = enterOverlay(element)
    const focusables = () => [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const initial = lastFocus && element.contains(lastFocus) ? lastFocus : element.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0] ?? element
    const remember = (event: FocusEvent) => { if (event.target instanceof HTMLElement) lastFocus = event.target }
    element.addEventListener("focusin", remember)
    if (!element.contains(document.activeElement)) initial.focus({ preventScroll: lastFocus !== undefined })

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab") return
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
      leave?.()
    })
  }))
}

