import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { PromptSectionPreview, PromptSectionSwitch } from "../../../protocol/settings/prompt-sections.js"

export type InstructionTextsClient = Pick<AttachedRuntimeClient, "query" | "onLane">

export type InstructionTexts =
  | { readonly kind: "no-chat" }
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "ready"; readonly previews: ReadonlyMap<PromptSectionSwitch, PromptSectionPreview> }

/** The text of all nine switches for the chat `chatId`, read at once on each lane, and again when the sections that
 *  are off change, because Commit and push also changes words of other sections. The text stays on screen while a
 *  later read runs or fails (PI-INTERACTION-062). */
export function useInstructionTexts(client: InstructionTextsClient, chatId: Accessor<string | undefined>, disabled: Accessor<readonly string[]>): Accessor<InstructionTexts> {
  const [texts, setTexts] = createSignal<InstructionTexts>({ kind: "loading" })
  const chat = createMemo(chatId)
  // Each publication of the configuration holds a new list, so its ids decide whether it changed.
  const off = createMemo(() => disabled().join("\n"))
  let latest = 0
  createEffect(on([chat, off], ([sessionId], previous) => {
    if (previous === undefined || sessionId !== previous[0]) setTexts({ kind: sessionId === undefined ? "no-chat" : "loading" })
    onCleanup(() => { latest += 1 })
    if (sessionId === undefined) return
    onCleanup(client.onLane(() => {
      const request = ++latest
      void client.query({ type: "promptSections", sessionId }).then((previews) => {
        if (request === latest) setTexts({ kind: "ready", previews: new Map(previews.map((preview) => [preview.id, preview])) })
      }).catch((error: unknown) => {
        if (request === latest && untrack(texts).kind !== "ready") setTexts({ kind: "failed", message: errorMessage(error) })
      })
    }))
  }))
  return texts
}