import type { WorkflowView } from "./types.js"

/** The conversations that a Resume of the run continues: the conversation of
 *  every attempt that started and did not finish. Parallel agents pause together, so a run can
 *  hold several, in row order. A settled attempt's conversation is never
 *  one of them. */
export function liveWorkflowConversations(queue: WorkflowView): readonly string[] {
  return queue.attempts.flatMap(({ status, lastConversationId }) =>
    (status === "pending" || status === "running") && lastConversationId !== undefined ? [lastConversationId] : [])
}
