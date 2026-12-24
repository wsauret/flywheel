import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import type { NoticedEnd } from "../../session/control/background-work/background-work-types.js"
import { prepareSessionFactAppend } from "../../session/persistence/session-fact-writer.js"
import { heldBackgroundNotification, heldBackgroundNotificationPut, type HeldBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"

/** Holds the notice of work that ended, for a conversation. One append records the end, holds the notice, and retires what
 *  the end makes void, so a crash leaves all of it or nothing (PI-AGENT-033). */
export async function holdNoticedEnd(writer: AsyncEventWriter, owner: { readonly sessionId: string; readonly conversationId: string }, notice: { readonly key: string; readonly text: string }, { record, retires = [] }: Pick<NoticedEnd, "record" | "retires">): Promise<HeldBackgroundNotification> {
  const destination = { target: "conversation", conversationId: owner.conversationId } as const
  await writer.append(prepareSessionFactAppend(owner.sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: record }, undefined,
    [heldBackgroundNotificationPut(destination, notice.text, notice.key), ...retires]))
  return heldBackgroundNotification(destination, notice.text, notice.key)
}
