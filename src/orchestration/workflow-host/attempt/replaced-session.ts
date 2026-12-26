import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { readAttemptStarts } from "../../../workflows/vm/host/attempt-conversations.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import { workflowMembershipReader } from "../../session/metadata/workflow-membership.js"

/** The session of the attempt that the attempt `attemptId` replaces as a retry or a continuation, or undefined when it
 *  replaces none or continues in that attempt's own session (ARCH-SESSIONS-012). */
export async function replacedAttemptSession(reader: AsyncEventStateReadSurface, workflowId: string, attemptId: string, sessionId: string): Promise<string | undefined> {
  const attempt = await workflowRunReader(reader).readAttempt(workflowId, attemptId)
  if (!attempt?.parentAttemptId || (attempt.provenance._tag !== "retry" && attempt.provenance._tag !== "continuation")) return undefined
  // Control clears the conversation of an attempt that outgrew its context, and the record of its starts keeps it.
  const conversationId = (await readAttemptStarts(reader, workflowId)).get(attempt.parentAttemptId)?.at(-1)
  const member = conversationId === undefined ? null : await workflowMembershipReader(reader).conversation(workflowId, conversationId)
  return member === null || member.sessionId === sessionId ? undefined : member.sessionId
}