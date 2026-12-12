import type { TextareaRenderable } from "@opentui/core"
import type { ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import type { TextEntryKeyEvent } from "../../terminal/keymap/text-entry.js"

/** Returns false for native editor movement. Local pending input precedes runtime
 * recall; only the main composer supplies a history fallback. */
export function handleComposerUp(prompt: TextareaRenderable, key: TextEntryKeyEvent, input: {
  readonly ready: boolean
  readonly active: boolean
  readonly local?: () => { readonly kind: "input"; readonly input: ChatInputLike } | { readonly kind: "waiting" } | null
  readonly queued?: () => ChatInputLike | null | Promise<ChatInputLike | null>
  readonly restore: (input: ChatInputLike) => void
  readonly settle: (input: ChatInputLike | null | Promise<ChatInputLike | null>) => void
  readonly history?: () => void
}): boolean {
  if (prompt.plainText.length > 0) {
    if (key.ctrl || key.meta || key.super || key.shift || prompt.virtualLineCount !== 1) return false
    prompt.cursorOffset = 0
    return true
  }
  if (!input.ready) return false
  const local = input.local?.()
  if (local?.kind === "input") { input.restore(local.input); return true }
  if (local?.kind === "waiting") return true
  const queued = input.active ? input.queued?.() : null
  if (queued) { input.settle(queued); return true }
  input.history?.()
  return true
}
