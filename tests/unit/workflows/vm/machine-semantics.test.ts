import { describe, expect, it } from "bun:test";
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js";
import { buildWorkflowControlInitializedFact } from "../../../../src/workflows/control-facts/family.js";
import {
  replayDecodedWorkflow,
  transitionDecodedWorkflow,
} from "../../../../src/workflows/vm/control/transition.js";

import { acknowledge, runningControl, startPreparedAttempt } from "./_machine-semantics-fixtures.js";

describe("workflow machine transitions", () => {
  it("fails only the agent whose retry exceeds the queue cap", () => {
    const base = runningControl({ retry: { max: 2, stuck: true } });
    const root = buildWorkflowControlInitializedFact({ ...base, guardrails: { ...base.guardrails, maxAttempts: 1 } });
    const proposed = transitionDecodedWorkflow(replayDecodedWorkflow(root.payload.control), {
      type: "ATTEMPT_FAILED",
      failure: { attemptId: "attempt", kind: "handoff", reason: "missing evidence", conversationId: "conversation" },
    });
    const pending = proposed.state.context.pending;
    if (!pending) throw new Error("Expected refusal commit");
    // The run fails because the parent reads the output of its last agent.
    expect(pending.facts.map(({ type }) => type)).toEqual(["attempt.failed", "workflow.failed", "workflow.control.committed"]);
    expect(pending.proposedCommitted.attempts).toHaveLength(1);
    expect(pending.proposedCommitted.attempts[0]).toMatchObject({
      state: { _tag: "failed", reason: 'missing evidence. Workflow control "retry" rejected insert_after: max attempts (1)' },
      handoff: null, conversationId: "conversation",
    });
    expect(pending.proposedCommitted.guardrails).toEqual(root.payload.control.guardrails);
    expect(acknowledge(proposed).state.lifecycle).toBe("failed");
    expect(replayWorkflowControl([root, ...pending.facts])).toEqual(pending.proposedCommitted);
  });

  it("distinguishes authored handoff retry, ordinary failure, and context overflow", () => {
    const retryBase = runningControl({ retry: { max: 2, stuck: true } });
    const uncharged = transitionDecodedWorkflow(replayDecodedWorkflow({
      ...retryBase,
      guardrails: { ...retryBase.guardrails, maxInserts: 0, maxMutationsPerAttempt: 1, attemptMutationsUsed: [{ attemptId: "attempt", used: 1 }] },
    }), {
      type: "ATTEMPT_FAILED",
      failure: { attemptId: "attempt", kind: "handoff", reason: "missing evidence", conversationId: "conversation" },
    });
    expect(uncharged.state.context.pending?.proposedCommitted.attempts).toHaveLength(2);
    expect(uncharged.state.context.pending?.proposedCommitted.guardrails.insertsUsed).toBe(0);
    const retried = startPreparedAttempt(acknowledge(uncharged));
    expect(retried.command).toMatchObject({
      kind: "run_attempts",
      attempts: [{ iteration: 2, priorRetryFeedback: "missing evidence", provenance: { _tag: "retry" } }],
    });

    for (const kind of ["fatal", "transient", "context_overflow", "missing_handoff"] as const) {
      const proposed = transitionDecodedWorkflow(replayDecodedWorkflow(runningControl()), {
        type: "ATTEMPT_FAILED",
        failure: { attemptId: "attempt", kind, reason: "unauthorized", conversationId: "conversation" },
      });
      expect(proposed.state.context.pending?.facts.map(({ type, version }) => `${type}@${version}`)).toContain("attempt.failed@4");
      const failed = acknowledge(proposed);
      expect(failed.state.lifecycle).toBe("failed");
      expect(failed.state.context.committed.attempts).toHaveLength(1);
      // An overflowed conversation cannot hold the step again, so a Resume starts it in a new one.
      expect(failed.state.context.committed.attempts[0]).toMatchObject({ state: { _tag: "failed", reason: "unauthorized" }, conversationId: kind === "context_overflow" ? null : "conversation" });
    }
  });
});
