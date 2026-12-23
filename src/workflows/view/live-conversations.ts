import type { WorkflowView } from "./types.js"

/** The conversations that a Resume of the run continues: the follow-up's
 *  when the run has one, else the conversation of every attempt that
 *  started and did not finish. Parallel agents pause together, so a run can
 *  hold several, in row order. A settled attempt's conversation is never
 *  one of them. */
export function liveWorkflowConversations(queue: WorkflowView): readonly string[] {
  if (queue.followUpConversationId !== undefined) return [queue.followUpConversationId]
  return queue.attempts.flatMap(({ status, lastConversationId }) =>
    (status === "pending" || status === "running") && lastConversationId !== undefined ? [lastConversationId] : [])
}
