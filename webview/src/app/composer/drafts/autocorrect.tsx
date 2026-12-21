import { createEffect, createMemo, createSignal, on, Show, type Accessor } from "solid-js"
import { Icon, ICONS } from "../../controls/icons.js"

const CHOICE_KEY = "flywheel.composer.autocorrect"

/** This browser's choice for messages. A browser that denies storage keeps the choice for the life of the page. */
function readChoice(): boolean {
  try {
    return localStorage.getItem(CHOICE_KEY) !== "off"
  } catch {
    return true
  }
}

function writeChoice(corrects: boolean): void {
  try {
    localStorage.setItem(CHOICE_KEY, corrects ? "on" : "off")
  } catch {
    // Storage denied: the choice lasts for this page and no longer.
  }
}

/** Autocorrect in the touch prompt (PI-INTERACTION-220). Under a coarse
 *  primary pointer, messages take the keyboard's corrections unless this
 *  browser chose otherwise, and a command pauses them without changing the
 *  choice. A fine pointer keeps the prompt's traits off and offers no control.
 *
 *  A phone keyboard reads its traits when it opens, so a change while it is
 *  open blurs the field and focuses it again on the next frame; an immediate
 *  refocus keeps the old traits. The field keeps its own selection through
 *  the refresh, and nothing reopens a keyboard that the reader closed or left. */
export function createAutocorrect(options: {
  field: Accessor<HTMLTextAreaElement | undefined>
  command: Accessor<boolean>
  focusKey: (action: string) => string
}) {
  const touch = matchMedia("(pointer: coarse)").matches
  const [chosen, setChosen] = createSignal(touch && readChoice())
  const paused = createMemo(() => touch && options.command())
  const corrects = createMemo(() => chosen() && !paused())
  // What the open keyboard read when the field last took focus.
  let correctsAtFocus: boolean | undefined
  const refresh = (): void => {
    const field = options.field()
    if (!field || field.ownerDocument.activeElement !== field || correctsAtFocus === corrects()) return
    field.blur()
    field.ownerDocument.defaultView!.requestAnimationFrame(() => {
      const active = field.ownerDocument.activeElement
      if (active === null || active === field.ownerDocument.body) field.focus({ preventScroll: true })
    })
  }
  // After the current handler: Back to chat edits the draft, then focuses the
  // field and moves its selection, and the refresh starts from that state.
  createEffect(on(corrects, () => queueMicrotask(refresh), { defer: true }))
  const toggle = (): void => {
    const next = !chosen()
    setChosen(next)
    writeChoice(next)
  }
  return {
    corrects,
    focused: (): void => { correctsAtFocus = corrects() },
    button: () => <Show when={touch}>
      <button type="button" class="composer-autocorrect" data-input-focus={options.focusKey("autocorrect")}
        aria-label="Autocorrect" aria-pressed={corrects()} disabled={paused()} onClick={toggle}>
        <span class="composer-autocorrect-mark" aria-hidden="true">ABC</span>
        <Icon path={corrects() ? ICONS.check : ICONS.close} size={10} />
      </button>
    </Show>,
  }
}
