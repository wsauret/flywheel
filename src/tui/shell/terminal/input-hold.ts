import type { KeyEvent, KeyHandler, PasteEvent } from "@opentui/core"

/** Holds what the person types while the place that it is for still opens,
 *  such as the text that arrives in one read with the Enter that opens a chat.
 *  The held input then runs again through the terminal's own key input, in its
 *  order, and a place that never opened drops it: no other place may get it. */
export function createInputHold(input: Pick<KeyHandler, "processParsedKey" | "processPaste">, clock: () => number = () => performance.now()) {
  let held: { readonly event: KeyEvent | PasteEvent; readonly at: number }[] | undefined
  let hold = 0
  let leaves: (key: KeyEvent) => boolean = () => false
  let replayedAt: number | undefined

  /** When the person made the input that runs now, which for held input is before it runs. */
  const inputAt = (): number => replayedAt ?? clock()

  function drop(): void {
    hold += 1
    held = undefined
  }

  return {
    inputAt,
    /** Takes a key or a paste while input is held. The exit key always passes. */
    take(event: KeyEvent | PasteEvent): boolean {
      if (held === undefined) return false
      if ("name" in event) {
        if (event.ctrl && event.name === "c") return false
        if (leaves(event)) {
          drop()
          return false
        }
      }
      event.preventDefault()
      event.stopPropagation()
      held.push({ event, at: inputAt() })
      return true
    },
    /** Holds input until `opened` answers whether its place is there. A later
     *  hold takes over what is held. A key that `leaving` accepts goes
     *  elsewhere: it ends the hold and drops what is held. */
    until(opened: Promise<boolean>, leaving: (key: KeyEvent) => boolean = () => false): void {
      const own = ++hold
      held ??= []
      leaves = leaving
      const release = (deliver: boolean): void => {
        if (own !== hold) return
        const events = held ?? []
        drop()
        if (!deliver) return
        try {
          for (const { event, at } of events) {
            replayedAt = at
            if ("bytes" in event) input.processPaste(event.bytes, event.metadata)
            else input.processParsedKey(event)
          }
        } finally { replayedAt = undefined }
      }
      void opened.then(release, () => { release(false) })
    },
  }
}

export type InputHold = ReturnType<typeof createInputHold>
