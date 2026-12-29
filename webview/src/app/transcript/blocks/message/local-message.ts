import type { PresentedWebBlock } from "../../../../client/session/residents/tool-runs.js"
import { attachmentKind } from "../../../../../../src/protocol/client/chat/attachments.js"
import { undeliveredNotice, type LocalChatSubmission } from "../../../../../../src/protocol/client/chat/chat-submissions.js"

/** A message this client sent that the runtime has not shown back yet, as a
 *  row of the person's own message: queued, shown as the runtime's output
 *  carries it, or with the `notice` that says why it is not delivered. The
 *  pictures come from what was sent, so nothing reads them. */
export function localMessage({ id, input, timestamp, delivery, carried }: LocalChatSubmission) {
  const notice = undeliveredNotice(delivery)
  const images = (input.attachments ?? []).filter((attachment) => attachmentKind(attachment.mediaType, attachment.name ?? "") === "image")
  const block = {
    kind: "userMessage" as const, id: `local:${id}`, content: input.invocation?.args ?? input.text,
    timestamp, pending: notice === undefined && (carried?.pending ?? true), injected: false, submissionIds: [id],
    ...(images.length > 0 ? { imageCount: images.length } : {}),
  }
  return {
    kind: "local" as const, id, notice,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a person's own message always shows as its own row.
    block: block as typeof block & PresentedWebBlock,
    body: { blockId: block.id, images },
  }
}

export type LocalMessage = ReturnType<typeof localMessage>
