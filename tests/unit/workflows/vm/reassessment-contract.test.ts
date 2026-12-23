import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js";
import type { Attempt, LogicalNode } from "../../../../src/workflows/control-facts/graph-types.js";
import { compileReassessmentOutput } from "../../../../src/workflows/definitions/reassessment-contract.js";
import { applyReassessment, reassessmentIssues, reassessmentProposal, type ReassessmentControl } from "../../../../src/workflows/vm/transitions/reassessment.js";
import { loadBriefs } from "../../../../src/workflows/definitions/brief.js";
import { loadedWorkflow } from "../../../helpers/workflow-files.js";
import { testIdentity } from "./_machine-semantics-fixtures.js";

const milestone = {
  type: "object",
  fields: {
    id: { type: "string", description: "The milestone id." },
    goal: { type: "string", description: "What the milestone delivers." },
  },
} as const;

const output = compileReassessmentOutput(milestone);
const workflow = { _tag: "workflow", workflowDefinitionId: "planned" } as const;
const REPEAT = "planned:node:2";
const ROUND_ONE = `${REPEAT}:round:1`;

function attempt(id: string, logicalNodeId: string, state: Attempt["state"], item: Attempt["item"]): Attempt {
  return {
    id, logicalNodeId, workflowDefinitionId: "planned", definitionId: logicalNodeId.endsWith(":node:1") ? "work" : "reassess",
    sequence: 1, iteration: 1, resumeRevertCount: 0, provenance: { _tag: "authored" },
    ownership: { _tag: "round", workflowDefinitionId: "planned", parentNodeId: REPEAT, round: 1 },
    state, parentAttemptId: null, conversationId: null, handoff: null, priorRetryFeedback: null, item,
  };
}

function agent(id: string, definitionId: string): LogicalNode {
  return {
    kind: "agent", id, workflowDefinitionId: "planned", order: 2, definitionId, name: definitionId, retry: null, condition: null,
    ownership: { _tag: "round", workflowDefinitionId: "planned", parentNodeId: REPEAT, round: 1 }, state: { _tag: "running" },
  };
}

// Round 1 of a repeat over three milestones ran p1 and its reassessment
// runs; p2 and p3 wait for their rounds.
const items = [{ id: "p1", goal: "First" }, { id: "p2", goal: "Second" }, { id: "p3", goal: "Third" }];
const control: ReassessmentControl = {
  graph: {
    nodes: [
      {
        kind: "repeat", id: REPEAT, workflowDefinitionId: "planned", order: 1, ownership: workflow, state: { _tag: "running" }, name: "Repeat 2",
        loop: { _tag: "each", source: { nodeId: "planned:node:1", field: "milestones" }, width: 3, reassess: `${ROUND_ONE}:node:2`, items },
      },
      agent(`${ROUND_ONE}:node:1`, "work"),
      agent(`${ROUND_ONE}:node:2`, "reassess"),
    ],
    dependencies: [], joins: [],
  },
  attempts: [
    attempt("work-1", `${ROUND_ONE}:node:1`, { _tag: "completed" }, items[0]!),
    attempt("reassess-1", `${ROUND_ONE}:node:2`, { _tag: "running" }, items[0]!),
  ],
};
const owner = { attemptId: "reassess-1", logicalNodeId: `${ROUND_ONE}:node:2` };

describe("the reassess contract of a repeat over items", () => {
  it("takes its item shape from the each source and decodes drop, replace, and insert", () => {
    const payload = Schema.decodeUnknownSync(output.schema)({
      summary: "Milestone two is obsolete, milestone three needs a new goal, and a cleanup milestone follows milestone one.",
      changes: [
        { action: "drop", item_id: "p2" },
        { action: "replace", item_id: "p3", item: { id: "p3", goal: "Third, revised" } },
        { action: "insert", item_id: "p1", item: { id: "p1b", goal: "Clean up" } },
      ],
    });
    expect(() => Schema.decodeUnknownSync(output.schema)({ summary: "x", changes: [{ action: "insert", item_id: "p1", item: { id: "p1b" } }] })).toThrow();

    expect(reassessmentIssues(payload, owner, control)).toEqual([]);
    expect(reassessmentProposal(payload, owner, control)).toEqual({
      proposalId: "reassess-1:reassessment",
      ownerNodeId: owner.logicalNodeId,
      reason: payload.summary,
      changes: [
        { kind: "drop_item", repeatNodeId: REPEAT, itemId: "p2", reason: 'Reassess dropped item "p2"' },
        { kind: "replace_item", repeatNodeId: REPEAT, itemId: "p3", item: { id: "p3", goal: "Third, revised" }, reason: 'Reassess replaced item "p3"' },
        { kind: "insert_item", repeatNodeId: REPEAT, afterItemId: "p1", item: { id: "p1b", goal: "Clean up" }, reason: 'Reassess inserted an item after "p1"' },
      ],
    });
  });

  it("refuses a proposed item id that an item or an earlier change already carries, and a change that names no remaining item", () => {
    const payload = Schema.decodeUnknownSync(output.schema)({
      summary: "Insert a milestone.",
      changes: [{ action: "insert", item_id: "p1", item: { id: "p2", goal: "Clash" } }, { action: "drop", item_id: "p1" }],
    });
    expect(reassessmentIssues(payload, owner, control).map(({ path }) => path)).toEqual(["changes.1.item_id", "changes.0.item.id"]);
    const twice = Schema.decodeUnknownSync(output.schema)({
      summary: "Insert one milestone twice.",
      changes: [{ action: "insert", item_id: "p1", item: { id: "p1b", goal: "Clean up" } }, { action: "insert", item_id: "p1", item: { id: "p1b", goal: "Clean up" } }],
    });
    expect(reassessmentIssues(twice, owner, control)).toMatchObject([{ path: "changes.1.item.id", message: 'Item id "p1b" is proposed twice by this reassessment' }]);
  });

  it("judges each change against the items that the changes before it leave", () => {
    const issues = (changes: readonly unknown[]) => reassessmentIssues(Schema.decodeUnknownSync(output.schema)({ summary: "Change the milestones.", changes }), owner, control);
    const gone = (id: string) => ({ path: "changes.1.item_id", message: `Item id "${id}" names an item that an earlier change of this reassessment dropped or replaced`, hint: "Name each item that a change acts on once, and anchor an insert on an item that stays." });
    expect(issues([{ action: "drop", item_id: "p2" }, { action: "drop", item_id: "p2" }])).toEqual([gone("p2")]);
    expect(issues([{ action: "drop", item_id: "p2" }, { action: "insert", item_id: "p2", item: { id: "p2b", goal: "After two" } }])).toEqual([gone("p2")]);
    expect(issues([{ action: "replace", item_id: "p3", item: { id: "p3b", goal: "Third, renamed" } }, { action: "drop", item_id: "p3" }])).toEqual([gone("p3")]);
    // An insert may anchor on an item that an earlier insert added.
    expect(issues([{ action: "insert", item_id: "p1", item: { id: "p1b", goal: "Clean up" } }, { action: "insert", item_id: "p1b", item: { id: "p1c", goal: "Document" } }])).toEqual([]);
  });

  // A replacement costs two mutations and an insertion one insert.
  it("applies a change group whole within the mutation and insert limits of its attempt, and refuses it whole past either", () => {
    const committed = (limits: Partial<CommittedWorkflowControl["guardrails"]>): CommittedWorkflowControl => ({
      ...control, definitionIdentity: testIdentity("planned", ["work", "reassess"]), workflowName: "Planned", frontier: [], status: "executing", followUp: null, aggregateSeq: 1,
      guardrails: { maxAttempts: 50, maxMutationsPerAttempt: 3, maxInserts: 1, insertsUsed: 0, attemptMutationsUsed: control.attempts.map(({ id }) => ({ attemptId: id, used: 0 })), ...limits },
    });
    const payload = Schema.decodeUnknownSync(output.schema)({
      summary: "Change both.",
      changes: [{ action: "replace", item_id: "p2", item: { id: "p2b", goal: "Second, revised" } }, { action: "insert", item_id: "p3", item: { id: "p4", goal: "Fourth" } }],
    });
    const apply = (limits: Partial<CommittedWorkflowControl["guardrails"]>) => applyReassessment(committed(limits), reassessmentProposal(payload, owner, control)!, control.attempts[1]!);
    const { control: applied } = apply({});
    expect(applied.graph.nodes[0]).toMatchObject({ loop: { items: [{ id: "p1" }, { id: "p2b" }, { id: "p3" }, { id: "p4" }] } });
    expect(applied.guardrails).toMatchObject({ insertsUsed: 1, attemptMutationsUsed: [{ used: 0 }, { attemptId: "reassess-1", used: 3 }] });
    expect(() => apply({ maxMutationsPerAttempt: 2 })).toThrow("exceeds mutation cap (2)");
    expect(() => apply({ maxInserts: 0 })).toThrow("max inserts (0)");
  });
});

describe("loading a reassess phase", () => {
  const planned = (reassess: { readonly output?: { readonly summary: string } } = {}) => loadedWorkflow({
    id: "planned",
    name: "Planned",
    phases: [
      { phase: "plan", name: "Plan", brief: "Write the milestones.", output: { fields: { milestones: { type: "list", max: 3, unique: "id", of: milestone, description: "The milestones." } } } },
      {
        repeat: { each: "plan.milestones", reassess: "reassess" },
        phases: [
          { phase: "work", name: "Work", brief: "Do the milestone." },
          { phase: "reassess", name: "Reassess", brief: "Check the remaining milestones.", ...reassess },
        ],
      },
    ],
  });

  it("gives the reassess phase the VM contract for the item type of its repeat", () => {
    const contents = loadBriefs(planned(), undefined).briefs;
    const reassess = contents.get("reassess");
    expect(reassess?.reassesses).toBe(true);
    expect(reassess?.output.schemaSha256).toBe(output.schemaSha256);
    expect(contents.get("work")?.reassesses).toBe(false);
  });

  it("refuses an output that the reassess phase declares itself", () => {
    expect(() => loadBriefs(planned({ output: { summary: "Mine." } }), undefined))
      .toThrow("the VM owns the output of a reassess phase; remove its output");
  });
});
