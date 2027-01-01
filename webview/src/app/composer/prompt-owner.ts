import { onCleanup, untrack } from "solid-js"
import { CLAIMED_ELSEWHERE } from "./composer-claim.js"
import type { ComposerHandle } from "./composer.js"

/** One view of the page. */
interface PromptPlace {
  readonly composer: ComposerHandle
  /** Opens Find over the view's transcript. */
  readonly openFind: (query?: string) => void
  /** The element that holds the whole view, its header and transcript included. */
  readonly root: () => Element | null | undefined
}

/** The one owner of where input goes that names no view: a key pressed outside
 *  every control, a command of the host, Find. It goes to the view that had
 *  the keyboard last in any of its controls, and to the center when none had. */
export function createPromptOwner() {
  /** The mounted views, the center first. */
  const places: PromptPlace[] = []
  let last: PromptPlace | undefined
  const view = (): PromptPlace | undefined => last ?? places[0]
  /** The composer that takes input. One whose agent has finished takes none, so its view gives way. */
  const prompt = (): ComposerHandle | undefined => untrack(() => [view(), ...places].find((place) => place?.composer.takesInput())?.composer ?? view()?.composer)

  const onFocusIn = (): void => {
    last = places.find(({ root }) => { const element = root(); return element?.contains(element.ownerDocument.activeElement) }) ?? last
  }
  // The window hears a key after every document listener, so a bracket that
  // moved the agent view is already taken here.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest(CLAIMED_ELSEWHERE))) return
    const composer = prompt()
    // A view that gives way sends its keys to a plain message box. A question takes only the keys of its own view, so
    // the next word for an agent that just finished answers nothing (PI-INTERACTION-010).
    if (composer === undefined || (composer !== view()?.composer && untrack(composer.covered))) return
    composer.takeKey(event)
  }

  return {
    view, prompt,
    /** The composer that shows `sessionId`. */
    of: (sessionId: string | undefined): ComposerHandle | undefined => places.find(({ composer }) => composer.sessionId() === sessionId)?.composer,
    /** Holds a view for as long as the Solid owner of its composer lives. With `takesInput`, the view counts as the one
     *  that had the keyboard last. */
    register(place: PromptPlace, takesInput = false): void {
      if (places.length === 0) {
        document.addEventListener("focusin", onFocusIn)
        globalThis.addEventListener("keydown", onKeyDown)
      }
      if (place.composer.center) places.unshift(place)
      else places.push(place)
      if (takesInput) last = place
      onCleanup(() => {
        places.splice(places.indexOf(place), 1)
        if (last === place) last = undefined
        if (places.length > 0) return
        document.removeEventListener("focusin", onFocusIn)
        globalThis.removeEventListener("keydown", onKeyDown)
      })
    },
  }
}

export type PromptOwner = ReturnType<typeof createPromptOwner>
