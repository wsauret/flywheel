import type { Accessor } from "solid-js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { PromptSectionPreview } from "../../../../../protocol/settings/prompt-sections.js"
import { createReading, type HeldReading } from "../../../state/domains/create-reading.js"

export type InstructionTextsClient = Pick<AttachedRuntimeClient, "query" | "onLane">

/** The text of all nine switches for the chat `chatId`. It is read again when the sections that are off change,
 *  because Commit and push also changes words of other sections. */
export function useInstructionTexts(client: InstructionTextsClient, chatId: Accessor<string | undefined>, disabled: Accessor<readonly string[]>): HeldReading<readonly PromptSectionPreview[]> {
  return createReading(client, () => {
    const sessionId = chatId()
    // Each publication of the configuration holds a new list, so its ids decide whether it changed.
    return sessionId === undefined ? undefined : { key: sessionId, revision: disabled().join("\n"), read: () => client.query({ type: "promptSections", sessionId }) }
  })
}
