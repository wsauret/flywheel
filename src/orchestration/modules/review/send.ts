import { createHash } from "node:crypto"
import { dirname } from "node:path"
import { Log } from "../../../infra/diagnostics/log.js"
import { reviewText } from "../../../infra/substrate/events/chat-input.js"
import type { SentReview } from "../../../infra/substrate/events/message-text.js"
import type { ReviewComment } from "../../../protocol/modules/review/index.js"
import type { ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { conversationPersonMessage } from "../../session/control/messaging/person-message-ledger.js"
import { personMessageKey } from "../../session/conversation/queued-user-inputs.js"
import { recordReview } from "./facts.js"
import type { ReviewSource } from "./ownership.js"

const log = Log.create({ service: "review" })

/** The session lane holds the draft set still through both writes. After a crash, replay reconstructs the
 *  same submission from comment creation order before any further change to that set. */
export async function deliverDrafts(
  services: Pick<ModuleProtocolServices, "eventWriter" | "projectionReader" | "sendChat">,
  sessionId: string, conversationId: string, sources: readonly ReviewSource[], comments: readonly ReviewComment[],
  mode: "send" | "reconcile",
): Promise<{ sent: true } | { sent: false; error?: string }> {
  const drafts = comments.filter(comment => !comment.sent)
  if (!drafts.length) return { sent: false }
  const roots = new Map(sources.map(source => [source.repositoryId, dirname(source.commonDir)]))
  const grouped = new Map<string, SentReview["comments"][number][]>()
  for (const { id, repositoryId, anchor: { path, side, line, endLine, quote }, body } of drafts) {
    const root = roots.get(repositoryId)
    if (!root) throw new Error("The repository for this comment is missing.")
    const group = grouped.get(root) ?? []
    group.push({ id, anchor: { path, side, line, endLine, quote }, body })
    grouped.set(root, group)
  }
  const review = Array.from(grouped, ([root, group]) => ({ root, comments: group }))
  const digest = createHash("sha256").update(JSON.stringify([sessionId, review])).digest("hex")
  const input = { text: reviewText(review), review, submissionIds: [digest] }
  const key = personMessageKey(input)
  const place = { sessionId, conversationId, kind: "chat" } as const
  if (!key || !await conversationPersonMessage(services.projectionReader, place, key)) {
    if (mode === "reconcile") return { sent: false }
    if (!services.sendChat) return { sent: false, error: "Chat is unavailable." }
    const answer = await services.sendChat(sessionId, input)
    if (!answer.ok) return { sent: false, error: answer.reason }
  }
  await recordReview(services.eventWriter, sessionId, {
    type: "review.sent", payload: { drafts: drafts.map(({ id, revision }) => ({ id, revision })) },
  })
  log.info("review sent", { repositories: review.length, comments: drafts.length })
  return { sent: true }
}
