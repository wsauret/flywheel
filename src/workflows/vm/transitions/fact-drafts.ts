import { CURRENT_PROPOSAL_ENCODING, type AttemptFailure, type ReassessmentChange, type WorkflowProposalEncoding } from "../../control-facts/events.js";
import type { GraphChange } from "../graph/graph-changes.js";
import type { ExpansionChange } from "../../control-facts/graph-types.js";
import type { WorkflowControlFactDraft } from "../../control-facts/family.js";

// The facts that a proposal drafts, each at the version of the proposal's
// encoding, so strict replay of a stored run re-derives exactly the fact
// that the run recorded. The control commits each draft; `control-facts/family.ts`
// holds the schemas that decode them.

type Draft<T extends WorkflowControlFactDraft["type"]> = Extract<WorkflowControlFactDraft, { type: T }>;

/** The record of one list expansion. */
export function buildGroupExpandedFact(
  payload: Omit<Draft<"group.expanded">["payload"], "changes"> & { readonly changes: readonly GraphChange[] },
): Draft<"group.expanded"> {
  return { type: "group.expanded", version: 3, actor: "flywheel", payload: { ...payload, changes: payload.changes.map(asExpansionChange) } };
}

/** One graph change as an expansion records it: an item or an agent of an
 *  item, an edge, or the join. */
function asExpansionChange(change: GraphChange): ExpansionChange {
  if (change.kind !== "add_node") return change;
  const { node } = change;
  if ((node.kind === "item" && node.ownership._tag === "list") || (node.kind === "agent" && node.ownership._tag === "item")) return { kind: "add_node", node, item: change.item };
  throw new Error(`Workflow invariant rejected expansion node "${node.id}", which is neither an item nor an agent of one`);
}

export function buildGroupExpansionRejectedFact(groupNodeId: string, reason: string): Draft<"group.expansion_rejected"> {
  return { type: "group.expansion_rejected", version: 1, actor: "flywheel", payload: { groupNodeId, reason } };
}
export function buildGroupSettledFact(payload: Draft<"group.settled">["payload"]): Draft<"group.settled"> {
  return { type: "group.settled", version: 1, actor: "flywheel", payload };
}
/** Build the fact of an attempt that failed for good at `encoding`. The
 *  budget-end mark came with encoding 15 and version 4 of the fact, and the
 *  changes that did not land and the provider's own text with encoding 16 and
 *  version 5. */
export function buildAttemptFailedFact(
  { attemptId, kind, reason, providerDetail, toolUses, budgetEnded, unlanded }: Pick<AttemptFailure, "attemptId" | "kind" | "reason" | "providerDetail" | "toolUses" | "budgetEnded" | "unlanded">,
  encoding: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING,
): Draft<"attempt.failed"> {
  const counted = toolUses === undefined ? {} : { toolUses };
  const ended = budgetEnded ? { budgetEnded } : {};
  if (encoding >= 16) return { type: "attempt.failed", version: 5, actor: "flywheel", payload: { attemptId, kind, reason, ...(providerDetail === undefined ? {} : { providerDetail }), ...counted, ...ended, ...(unlanded ? { unlanded } : {}) } };
  if (kind === "work_not_landed") throw new Error(`Workflow invariant rejected failure kind "${kind}" at encoding ${encoding}`);
  if (encoding === 15) return { type: "attempt.failed", version: 4, actor: "flywheel", payload: { attemptId, kind, reason, ...counted, ...ended } };
  return { type: "attempt.failed", version: 3, actor: "flywheel", payload: { attemptId, kind, reason, ...counted } };
}
export function buildAttemptStartedFact(attemptId: string): Draft<"attempt.started"> {
  return { type: "attempt.started", version: 1, actor: "flywheel", payload: { attemptId } };
}
export function buildAttemptSucceededFact(attemptId: string, toolUses?: number): Draft<"attempt.succeeded"> {
  return { type: "attempt.succeeded", version: 3, actor: "flywheel", payload: { attemptId, ...(toolUses === undefined ? {} : { toolUses }) } };
}
export function buildAttemptRetryInsertedFact(attemptId: string, retryAttemptId: string, feedback: string, toolUses?: number): Draft<"attempt.retry_inserted"> {
  return { type: "attempt.retry_inserted", version: 2, actor: "flywheel", payload: { attemptId, retryAttemptId, feedback, ...(toolUses === undefined ? {} : { toolUses }) } };
}
export function buildAttemptResumeCapExceededFact(): Draft<"attempt.resume_cap_exceeded"> {
  return { type: "attempt.resume_cap_exceeded", version: 1, actor: "flywheel", payload: {} };
}
export function buildAttemptResumeRecoveredFact(): Draft<"attempt.resume_recovered"> {
  return { type: "attempt.resume_recovered", version: 1, actor: "flywheel", payload: {} };
}
/** Record the accepted changes of a reassessment. */
export function buildWorkflowReassessedFact(proposalId: string, changes: readonly ReassessmentChange[]): Draft<"workflow.reassessed"> {
  return { type: "workflow.reassessed", version: 3, actor: "flywheel", payload: { proposalId, changes } };
}
export function buildWorkflowPausedFact(reason: string): Draft<"workflow.paused"> {
  return { type: "workflow.paused", version: 1, actor: "flywheel", payload: { reason } };
}
export function buildWorkflowResumedFact(): Draft<"workflow.resumed"> {
  return { type: "workflow.resumed", version: 1, actor: "flywheel", payload: {} };
}
export function buildWorkflowAbortedFact(reason: string): Draft<"workflow.aborted"> {
  return { type: "workflow.aborted", version: 1, actor: "flywheel", payload: { reason } };
}
export function buildWorkflowCompletedFact(): Draft<"workflow.completed"> {
  return { type: "workflow.completed", version: 1, actor: "flywheel", payload: {} };
}
export function buildWorkflowFailedFact(): Draft<"workflow.failed"> {
  return { type: "workflow.failed", version: 1, actor: "flywheel", payload: {} };
}
