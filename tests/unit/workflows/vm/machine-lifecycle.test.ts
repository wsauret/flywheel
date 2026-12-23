import { describe, expect, it } from "bun:test";
import type { WorkflowTransitionResult } from "../../../../src/workflows/vm/control/commands.js";
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js";
import {
  initializeWorkflow,
  transitionDecodedWorkflow,
} from "../../../../src/workflows/vm/control/transition.js";
import { testIdentity } from "./_machine-semantics-fixtures.js";

function control(): CommittedWorkflowControl {
  const ownership = { _tag: "workflow", workflowDefinitionId: "fake" } as const;
  return {
    definitionIdentity: testIdentity("fake", ["work"]),
    workflowName: "Fake",
    graph: {
      nodes: [{
        kind: "agent", id: "node-1", workflowDefinitionId: "fake", order: 0, ownership,
        state: { _tag: "ready" },
        definitionId: "work", name: "Work", retry: null, condition: null,
      }],
      dependencies: [], joins: [],
    },
    attempts: [{
      id: "attempt-1", logicalNodeId: "node-1", workflowDefinitionId: "fake", definitionId: "work",
      sequence: 1, iteration: 1, resumeRevertCount: 0, provenance: { _tag: "authored" }, ownership,
      state: { _tag: "pending" },
      parentAttemptId: null, conversationId: null, handoff: null, priorRetryFeedback: null, item: null,
    }],
    frontier: ["node-1"],
    guardrails: {
      maxAttempts: 50, maxMutationsPerAttempt: 3, maxInserts: 20, insertsUsed: 0,
      attemptMutationsUsed: [{ attemptId: "attempt-1", used: 0 }],
    },
    status: "ready",
    followUp: null,
    aggregateSeq: 0,
  };
}

function acknowledge(result: WorkflowTransitionResult): WorkflowTransitionResult {
  const pending = result.state.context.pending;
  if (!pending) throw new Error("test transition must have a pending commit");
  return transitionDecodedWorkflow(result.state, {
    type: "COMMIT_SUCCEEDED",
    proposalId: pending.proposalId,
    aggregateSeq: pending.proposedCommitted.aggregateSeq,
  });
}

describe("workflow machine lifecycle", () => {
  it("ignores stale and duplicate commits and pauses, resumes and aborts the committed attempt", () => {
    const initial = initializeWorkflow(control());
    expect(initial).toMatchObject({ state: { lifecycle: "ready", context: { pending: null } }, command: { kind: "none" } });

    const proposed = transitionDecodedWorkflow(initial.state, { type: "START" });
    expect(proposed.state.lifecycle).toBe("awaiting_commit");
    expect(proposed.command.kind).toBe("commit");
    expect(proposed.state.context.committed).toEqual(initial.state.context.committed);
    expect(proposed.state.context.pending?.proposedCommitted.attempts[0]?.state._tag).toBe("pending");

    const stale = transitionDecodedWorkflow(proposed.state, { type: "COMMIT_SUCCEEDED", proposalId: "stale", aggregateSeq: 1 });
    expect(stale.state).toEqual(proposed.state);
    expect(stale.command.kind).toBe("none");

    const prepared = acknowledge(proposed);
    expect(prepared.state.lifecycle).toBe("ready");
    expect(prepared.state.context.pending).toBeNull();
    expect(prepared.command).toMatchObject({ kind: "prepare_attempt", attempt: { attemptId: "attempt-1" } });

    const started = transitionDecodedWorkflow(prepared.state, {
      type: "ATTEMPT_STARTED", attemptId: "attempt-1", conversationId: "conversation-1",
    });
    expect(started.state.context.pending?.facts.map(({ type }) => type)).toEqual([
      "attempt.started", "workflow.control.committed",
    ]);
    const executing = acknowledge(started);
    expect(executing.state.lifecycle).toBe("executing");
    expect(executing.state.context.committed.attempts[0]).toMatchObject({
      state: { _tag: "running" }, conversationId: "conversation-1",
    });
    expect(executing.command).toMatchObject({ kind: "run_attempts", attempts: [{ attemptId: "attempt-1" }] });

    const duplicate = transitionDecodedWorkflow(executing.state, {
      type: "COMMIT_SUCCEEDED",
      proposalId: started.state.context.pending?.proposalId ?? "missing",
      aggregateSeq: executing.state.context.committed.aggregateSeq,
    });
    expect(duplicate.command.kind).toBe("none");
    expect(duplicate.state).toEqual(executing.state);
    const paused = acknowledge(transitionDecodedWorkflow(executing.state, { type: "PAUSE", reason: "operator" }));
    expect(paused.state.lifecycle).toBe("paused");
    expect(paused.command.kind).toBe("none");

    const resumed = acknowledge(transitionDecodedWorkflow(paused.state, { type: "RESUME", readers: {} }));
    expect(resumed.state.lifecycle).toBe("ready");
    expect(resumed.command.kind).toBe("prepare_attempt");

    const abortProposal = transitionDecodedWorkflow(resumed.state, { type: "ABORT", reason: "operator" });
    expect(abortProposal.state.context.pending?.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow.aborted", payload: expect.objectContaining({ reason: "operator" }) }),
    ]));
    const aborted = acknowledge(abortProposal);
    expect(aborted.state.lifecycle).toBe("paused");
    expect(aborted.state.context.committed.status).toBe("paused");
    expect(aborted.state.context.committed.attempts[0]?.state._tag).toBe("pending");
    expect(aborted.state.context.pending).toBeNull();
  });

  it("does not consult wall-clock time", () => {
    const realNow = Date.now;
    Date.now = () => { throw new Error("Date.now is forbidden"); };
    try {
      const proposed = transitionDecodedWorkflow(initializeWorkflow(control()).state, { type: "START" });
      expect(acknowledge(proposed).command.kind).toBe("prepare_attempt");
    } finally {
      Date.now = realNow;
    }
  });
});
