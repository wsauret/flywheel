/** A tap outside every field and control puts the keyboard away, the way a
 *  native app does. Safari leaves a focused field focused when a tap lands on
 *  plain content, so the keyboard would otherwise stay up until its own
 *  accessory bar is used. Controls keep focus where it is: tapping Answer or a
 *  choice must not first drop the keyboard the field still needs. Only a tap
 *  counts: a touch that becomes a scroll ends in `pointercancel`, never
 *  `pointerup`, so a person can scroll to a field the keyboard covers. */
interface KeyboardDismissal {
  readonly onPointerDown: (event: PointerEvent) => void
  readonly onPointerUp: (event: PointerEvent) => void
  readonly onPointerCancel: () => void
}

export function dismissKeyboardOutside(): KeyboardDismissal {
  let pending: number | undefined
  return {
    onPointerDown(event) {
      pending = event.pointerType === "touch" ? event.pointerId : undefined
    },
    onPointerUp(event) {
      if (event.pointerId !== pending) return
      pending = undefined
      const active = document.activeElement
      if (!(active instanceof HTMLElement)) return
      const editable = active.matches("input, textarea, [contenteditable]")
      if (!editable) return
      const target = event.target
      if (target instanceof Element && target.closest("input, textarea, [contenteditable], button, [role='button'], [role='option'], a")) return
      active.blur()
    },
    onPointerCancel() {
      pending = undefined
    },
  }
}
