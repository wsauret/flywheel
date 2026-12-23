import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js";
import { attemptIdOf, type Attempt, type LogicalNode } from "../../control-facts/graph-types.js";
import { isContainerNode } from "../graph/graph-changes.js";

export function lastRunAttempt(control: CommittedWorkflowControl, nodeId: string): Attempt | undefined {
  return control.attempts.findLast((attempt) => attempt.logicalNodeId === nodeId && attempt.state._tag !== "skipped");
}

/** Failed agent nodes whose failed latest execution a person can reopen.
 *  An agent of an item is one of them only in a proposal of encoding 14 or
 *  later, so the replay of an earlier Resume reopens what it reopened then. */
export function retriableFailedNodes(control: CommittedWorkflowControl, encoding: number): readonly LogicalNode[] {
  return control.graph.nodes.filter((node) => !isContainerNode(node)
    && node.state._tag === "failed" && (node.ownership._tag !== "item" || encoding >= 14)
    && lastRunAttempt(control, node.id)?.state._tag === "failed");
}

/** Replaces an execution without buying another retry or structural
 *  allocation. A failed execution continues in its own conversation
 *  (`reopenedConversation`), or in a fresh one when its conversation
 *  overflowed. A `rerun` runs a finished execution again in a fresh
 *  conversation, because what it read changed. */
export function continuationAttempt(control: CommittedWorkflowControl, attempt: Attempt, rerun = false): Attempt {
  const sequence = control.attempts.reduce((max, candidate) => candidate.logicalNodeId === attempt.logicalNodeId ? Math.max(max, candidate.sequence) : max, 0) + 1;
  const { handoffIssues: _handoffIssues, ...source } = attempt;
  return {
    ...source, id: attemptIdOf(attempt.logicalNodeId, sequence), sequence,
    state: { _tag: "pending" }, conversationId: null, handoff: null,
    parentAttemptId: attempt.id,
    provenance: {
      _tag: "continuation", reason: rerun ? "rerun" : attempt.conversationId === null ? "overflow" : "reopen",
      sourceConversationId: rerun ? null : attempt.conversationId,
      chargeAttemptId: attempt.provenance._tag === "continuation" ? attempt.provenance.chargeAttemptId : attempt.id,
    },
  };
}

/** The conversation that a reopened agent continues in: its failed
 *  attempt's own, so the agent keeps one session and one conversation. A
 *  start commits it, so control stays the same for the replay of a Resume
 *  that an earlier build continued in a copy. */
export function reopenedConversation(attempt: Attempt): string | null {
  return attempt.provenance._tag === "continuation" && attempt.provenance.reason === "reopen" ? attempt.provenance.sourceConversationId : null;
}
