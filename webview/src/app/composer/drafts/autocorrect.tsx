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

/** The attributes that a touch keyboard reads from the field in focus. */
const KEYBOARD_TRAITS = ["autocorrect", "autocapitalize", "spellcheck", "enterkeyhint"] as const

const keyboardTraits = (field: HTMLTextAreaElement): string => KEYBOARD_TRAITS.map(name => field.getAttribute(name)).join(" ")

/** An empty field out of sight that asks for the same keyboard as `field`. */
function keyboardTwin(field: HTMLTextAreaElement): HTMLTextAreaElement {
  const twin = field.ownerDocument.createElement("textarea")
  twin.className = "visually-hidden"
  // iOS zooms the page into a focused field with smaller text.
  twin.style.fontSize = "var(--fw-text-field)"
  for (const name of KEYBOARD_TRAITS) twin.setAttribute(name, field.getAttribute(name) ?? "")
  return twin
}

/** Autocorrect in the touch prompt (PI-INTERACTION-220). Under a coarse
 *  primary pointer, messages take the keyboard's corrections unless this
 *  browser chose otherwise, and a command pauses them without changing the
 *  choice. A fine pointer keeps the prompt's traits off and offers no control.
 *
 *  A phone keyboard reads its traits when a field takes focus, and a blur
 *  closes it. So a change while it is open passes focus to a temporary twin of
 *  the field and straight back: an editable field holds focus throughout, and
 *  the keyboard stays open. Focusing the field alone keeps the old traits. The
 *  field keeps its own selection through the refresh, and nothing reopens a
 *  keyboard that the reader closed or left. */
export function createAutocorrect(options: {
  field: Accessor<HTMLTextAreaElement | undefined>
  touch: boolean
  returnKey: Accessor<"go" | "send" | "enter">
  focusKey: (action: string) => string
}) {
  const { touch } = options
  const [chosen, setChosen] = createSignal(touch && readChoice())
  const paused = createMemo(() => touch && options.returnKey() !== "enter")
  const corrects = createMemo(() => chosen() && !paused())
  // What the open keyboard read when the field last took focus.
  let traitsAtFocus: string | undefined
  const refresh = (): void => {
    const field = options.field()
    if (!field || field.ownerDocument.activeElement !== field || traitsAtFocus === keyboardTraits(field)) return
    const twin = keyboardTwin(field)
    field.ownerDocument.body.append(twin)
    twin.focus({ preventScroll: true })
    field.focus({ preventScroll: true })
    twin.remove()
  }
  // After the current handler: Back to session edits the draft, then focuses the
  // field and moves its selection, and the refresh starts from that state.
  // A command also changes the Return key's label, with corrections on or off.
  if (touch) createEffect(on([corrects, options.returnKey], () => queueMicrotask(refresh), { defer: true }))
  const toggle = (): void => {
    const next = !chosen()
    setChosen(next)
    writeChoice(next)
  }
  return {
    corrects,
    focused: (): void => {
      const field = options.field()
      if (field) traitsAtFocus = keyboardTraits(field)
    },
    button: () => <Show when={touch}>
      <button type="button" class="composer-autocorrect" data-input-focus={options.focusKey("autocorrect")}
        aria-label="Autocorrect" aria-pressed={corrects()} disabled={paused()} onClick={toggle}>
        <span class="composer-autocorrect-mark" aria-hidden="true">ABC</span>
        <Icon path={corrects() ? ICONS.check : ICONS.close} size={10} />
      </button>
    </Show>,
  }
}
