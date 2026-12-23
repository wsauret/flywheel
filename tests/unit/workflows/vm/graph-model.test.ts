import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import { WorkflowGraphSchema } from "../../../../src/workflows/control-facts/graph-types.js";
import {
  CommittedWorkflowControlSchema,
  parseCommittedWorkflowControl,
} from "../../../../src/workflows/control-facts/committed-control.js";
import { parseWorkflowCommand } from "../../../../src/workflows/vm/control/commands.js";
import { WorkflowProposalEventSchema } from "../../../../src/workflows/control-facts/events.js";
import { testIdentity } from "./_machine-semantics-fixtures.js";

const decodeWorkflowGraph = Schema.decodeUnknownSync(WorkflowGraphSchema, { onExcessProperty: "error" });
const decodeProposalEvent = Schema.decodeUnknownSync(WorkflowProposalEventSchema, { onExcessProperty: "error" });
const ownership = { _tag: "workflow", workflowDefinitionId: "workflow" } as const;
const graph = {
  nodes: [{
    kind: "agent",
    id: "node-1",
    workflowDefinitionId: "workflow",
    order: 0,
    ownership,
    state: { _tag: "ready" },
    definitionId: "step-one",
    name: "One",
    condition: null,
    retry: null,
  }],
  dependencies: [],
  joins: [],
} as const;
const control = {
  definitionIdentity: testIdentity("workflow", ["step-one"]),
  workflowName: "Workflow",
  graph,
  attempts: [{
    id: "attempt-1",
    logicalNodeId: "node-1",
    workflowDefinitionId: "workflow",
    definitionId: "step-one",
    sequence: 1,
    iteration: 1,
    resumeRevertCount: 0,
    provenance: { _tag: "authored" },
    ownership,
    state: { _tag: "pending" },
    parentAttemptId: null,
    conversationId: null,
    handoff: null,
    priorRetryFeedback: null,
    item: null,
  }],
  frontier: ["node-1"],
  guardrails: {
    maxAttempts: 50,
    maxMutationsPerAttempt: 3,
    maxInserts: 20,
    insertsUsed: 0,
    attemptMutationsUsed: [{ attemptId: "attempt-1", used: 0 }],
  },
  status: "ready",
  followUp: null,
  aggregateSeq: 0,
} as const;

describe("workflow VM graph model", () => {
  it("strictly decodes and round-trips graph and committed control data", () => {
    const decodedGraph = decodeWorkflowGraph(graph);
    const decodedControl = parseCommittedWorkflowControl(control);

    expect(Schema.encodeUnknownSync(WorkflowGraphSchema)(decodedGraph)).toEqual(graph);
    expect(Schema.encodeUnknownSync(CommittedWorkflowControlSchema)(decodedControl)).toEqual(control);
  });

  it("rejects missing writer fields and excess fields", () => {
    expect(() => decodeWorkflowGraph({ ...graph, extra: true })).toThrow();
    const { joins: _joins, ...missingJoins } = graph;
    expect(() => decodeWorkflowGraph(missingJoins)).toThrow();
    expect(() => parseCommittedWorkflowControl({ ...control, frontier: undefined })).toThrow();
    const { guardrails: _guardrails, ...missingGuardrails } = control;
    expect(() => parseCommittedWorkflowControl(missingGuardrails)).toThrow();
    const [attempt] = control.attempts;
    if (!attempt) throw new Error("test control must contain an attempt");
    const { resumeRevertCount: _resumeRevertCount, ...missingResumeCount } = attempt;
    expect(() => parseCommittedWorkflowControl({ ...control, attempts: [missingResumeCount] })).toThrow();
    const { item: _item, ...missingItem } = attempt;
    expect(() => parseCommittedWorkflowControl({ ...control, attempts: [missingItem] })).toThrow();
  });

  it("keeps concrete attempt states distinct from logical node states", () => {
    const [attempt] = control.attempts;
    if (!attempt) throw new Error("test control must contain an attempt");
    expect(parseCommittedWorkflowControl({
      ...control,
      attempts: [{ ...attempt, state: { _tag: "skipped", reason: "Reassessed" } }],
    }).attempts[0]?.state._tag).toBe("skipped");
    expect(() => parseCommittedWorkflowControl({
      ...control,
      attempts: [{ ...attempt, state: { _tag: "blocked", reason: "No", causedBy: [] } }],
    })).toThrow();
  });

  it("discriminates exact command and event variants", () => {
    const commands = [
      { kind: "commit", proposal: { proposalId: "p", expectedSeq: 0, facts: [] } },
      {
        kind: "prepare_attempt",
        attempt: {
          attemptId: "a", logicalNodeId: "n", definitionId: "step-one", workflowDefinitionId: "workflow",
          conversationId: null, iteration: 1, provenance: { _tag: "authored" }, priorRetryFeedback: null, item: null, scope: { _tag: "workflow" },
        },
      },
      { kind: "run_attempts", attempts: [] },
      { kind: "none" },
    ];
    expect(commands.map((command) => parseWorkflowCommand(command).kind)).toEqual([
      "commit",
      "prepare_attempt",
      "run_attempts",
      "none",
    ]);

    const events = [
      { type: "START" },
      { type: "ATTEMPT_STARTED", attemptId: "a", conversationId: "conversation-a" },
      { type: "ATTEMPT_FAILED", failure: { attemptId: "a", kind: "fatal", reason: "failed", conversationId: null } },
      { type: "ATTEMPT_SUCCEEDED", outcome: { attemptId: "a", conversationId: null, handoff: {}, reassessment: null } },
      { type: "PAUSE", reason: "operator" },
      { type: "RESUME", readers: {} },
      { type: "ABORT", reason: "operator" },
    ] as const;
    expect(events.map((event) => decodeProposalEvent(event).type)).toEqual(events.map(({ type }) => type));
    expect(() => parseWorkflowCommand({ kind: "none", extra: true })).toThrow();
    expect(() => decodeProposalEvent({ type: "RESUME", readers: {}, extra: true })).toThrow();
    expect(() => decodeProposalEvent({ type: "ATTEMPT_STARTED", attemptId: "a", conversationId: null })).toThrow();
  });
});
