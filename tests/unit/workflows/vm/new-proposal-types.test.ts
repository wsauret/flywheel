import { expect, expectTypeOf, test } from "bun:test";
import { Schema } from "effect";
import { WorkflowProposalEventSchema, type WorkflowProposalEvent } from "../../../../src/workflows/control-facts/events.js";
import type { createWorkflowHostCommitController } from "../../../../src/workflows/vm/host/host-commit-controller.js";

/** The event a running workflow host can commit. */
type CommittableEvent = Parameters<ReturnType<typeof createWorkflowHostCommitController>["commit"]>[0]["event"];

const storedBlock: Extract<WorkflowProposalEvent, { type: "ATTEMPT_BLOCKED" }> = {
  type: "ATTEMPT_BLOCKED",
  blocked: { attemptId: "attempt", conversationId: "conversation", handoff: { outcome: { state: "blocked", reason: "reason", evidence: "evidence" } } },
  correctiveDefinitionId: null,
};

const succeeded: CommittableEvent = {
  type: "ATTEMPT_SUCCEEDED",
  outcome: { attemptId: "attempt", conversationId: "conversation", handoff: {}, reassessment: null },
};

test("replay accepts ATTEMPT_BLOCKED but the host can only commit current events", () => {
  expectTypeOf<Extract<CommittableEvent, { type: "ATTEMPT_BLOCKED" }>>().toBeNever();
  const decode = Schema.decodeUnknownSync(WorkflowProposalEventSchema);
  expect(decode(storedBlock)).toEqual(storedBlock);
  expect(decode(succeeded)).toEqual(succeeded);
});
