import type { TextareaRenderable } from "@opentui/core"
import type { ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import type { TextEntryKeyEvent } from "../../terminal/keymap/text-entry.js"

/** Move down one displayed row, or to the end if there is no row below.
 * Leave modified keys to the native editor. */
export function handleComposerDown(prompt: TextareaRenderable, key: TextEntryKeyEvent): boolean {
  if (key.ctrl || key.meta || key.super || key.shift) return false
  const offset = prompt.cursorOffset
  prompt.moveCursorDown()
  if (prompt.cursorOffset === offset) prompt.gotoBufferEnd()
  return true
}

/** Returns false for native editor movement. At column one the main composer
 * opens history, after pending input gets priority in an empty prompt. */
export function handleComposerUp(prompt: TextareaRenderable, key: TextEntryKeyEvent, input: {
  readonly ready: boolean
  readonly active: boolean
  readonly local?: () => { readonly kind: "input"; readonly input: ChatInputLike } | { readonly kind: "waiting" } | null
  readonly queued?: () => ChatInputLike | null | Promise<ChatInputLike | null>
  readonly restore: (input: ChatInputLike) => void
  readonly settle: (input: ChatInputLike | null | Promise<ChatInputLike | null>) => void
  readonly history?: () => void
}): boolean {
  const empty = prompt.plainText.length === 0
  if (!empty && (key.ctrl || key.meta || key.super || key.shift)) return false
  const { visualCol, visualRow } = prompt.visualCursor
  if (visualCol !== 0) {
    if (visualRow !== 0 || prompt.editorView.getViewport().offsetY !== 0) return false
    prompt.cursorOffset = 0
    return true
  }
  if (empty) {
    if (!input.ready) return false
    const local = input.local?.()
    if (local?.kind === "input") { input.restore(local.input); return true }
    if (local?.kind === "waiting") return true
    const queued = input.active ? input.queued?.() : null
    if (queued) { input.settle(queued); return true }
  }
  if (!input.history) return false
  input.history()
  return true
}
