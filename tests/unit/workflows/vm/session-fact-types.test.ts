import { describe, expect, it } from "bun:test";
import { hashContent } from "../../../../src/workflows/provenance/definition-hash.js";
import { buildWorkflowCompilationFacts } from "../../../../src/workflows/definitions/definition-provenance-fact-writers.js";
import { buildHandoffValidatedFact, buildHandoffWrittenFact } from "../../../../src/workflows/output-contract/facts.js";
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js";
import { buildWorkflowControlCommittedFact, committedWorkflowEvent, buildWorkflowControlInitializedFact, buildWorkflowControlRecoveredFact, buildDefinitionIdentityMigratedFact, buildDefinitionIdentityAdoptedFact } from "../../../../src/workflows/control-facts/family.js";
import { parseWorkflowSessionFact } from "../../../../src/workflows/vm/facts/session-facts.js";
import { buildAttemptFailedFact, buildAttemptResumeCapExceededFact, buildAttemptResumeRecoveredFact, buildAttemptRetryInsertedFact, buildAttemptStartedFact, buildAttemptSucceededFact, buildWorkflowAbortedFact, buildWorkflowCompletedFact, buildWorkflowFailedFact, buildWorkflowPausedFact, buildWorkflowReassessedFact, buildWorkflowResumedFact } from "../../../../src/workflows/vm/transitions/fact-drafts.js";
import { testIdentity } from "./_machine-semantics-fixtures.js";
import { testResolvedAgent, testSkill } from "../../../helpers/skill-fixtures.js";
import { loadedWorkflow } from "../../../helpers/workflow-files.js";

const ownership = { _tag: "workflow", workflowDefinitionId: "workflow" } as const;

function control(): CommittedWorkflowControl {
  return {
    definitionIdentity: testIdentity("workflow", ["step"]),
    workflowName: "Workflow",
    graph: {
      nodes: [{
        kind: "agent", id: "node", workflowDefinitionId: "workflow", order: 0, ownership,
        state: { _tag: "ready" }, definitionId: "step", name: "Step", condition: null, retry: null,
      }],
      dependencies: [], joins: [],
    },
    attempts: [{
      id: "attempt", logicalNodeId: "node", workflowDefinitionId: "workflow", definitionId: "step",
      sequence: 1, iteration: 1, resumeRevertCount: 0, provenance: { _tag: "authored" }, ownership,
      state: { _tag: "pending" }, parentAttemptId: null, conversationId: null, handoff: null,
      priorRetryFeedback: null, item: null,
    }],
    frontier: ["node"],
    guardrails: {
      maxAttempts: 50, maxMutationsPerAttempt: 3, maxInserts: 20, insertsUsed: 0,
      attemptMutationsUsed: [{ attemptId: "attempt", used: 0 }],
    },
    status: "ready",
    followUp: null,
    aggregateSeq: 0,
  };
}

describe("workflow session facts", () => {
  it("keeps an unknown tool count absent and a measured count, and refuses a negative one", () => {
    for (const fact of [buildAttemptSucceededFact("attempt"), buildAttemptFailedFact({ attemptId: "attempt", kind: "fatal", reason: "failed" }, 14), buildAttemptFailedFact({ attemptId: "attempt", kind: "fatal", reason: "failed" }), buildAttemptRetryInsertedFact("attempt", "retry", "feedback")]) {
      expect(parseWorkflowSessionFact(fact).payload).not.toHaveProperty("toolUses");
      expect(parseWorkflowSessionFact({ ...fact, payload: { ...fact.payload, toolUses: 0 } }).payload).toHaveProperty("toolUses", 0);
      expect(() => parseWorkflowSessionFact({ ...fact, payload: { ...fact.payload, toolUses: -1 } })).toThrow();
    }
  });

  it("builds the complete current control vocabulary as strict typed facts", () => {
    const initialized = buildWorkflowControlInitializedFact({ ...control(), phaseSections: { step: "review" } });
    const drafts = [
      buildAttemptStartedFact("attempt"),
      buildAttemptSucceededFact("attempt"),
      buildAttemptRetryInsertedFact("attempt", "retry", "feedback"),
      buildAttemptResumeCapExceededFact(),
      buildAttemptResumeRecoveredFact(),
      buildWorkflowReassessedFact("proposal", [{ kind: "drop_item", repeatNodeId: "node", itemId: "item", reason: "obsolete" }]),
      buildWorkflowPausedFact("operator"),
      buildWorkflowResumedFact(),
      buildWorkflowAbortedFact("operator"),
      buildWorkflowCompletedFact(),
      buildWorkflowFailedFact(),
    ];
    const facts = [
      initialized,
      ...drafts,
      buildWorkflowControlCommittedFact("proposal", { type: "START" }),
    ];
    expect(initialized.version).toBe(16);
    expect(() => parseWorkflowSessionFact({ ...initialized, version: 15 })).toThrow("phaseSections");
    expect(drafts.find(({ type }) => type === "workflow.reassessed")?.version).toBe(3);
    expect(facts.at(-1)?.version).toBe(16);

    expect(facts.map(({ type }) => type)).toEqual([
      "workflow.control.initialized",
      "attempt.started",
      "attempt.succeeded",
      "attempt.retry_inserted",
      "attempt.resume_cap_exceeded",
      "attempt.resume_recovered",
      "workflow.reassessed",
      "workflow.paused",
      "workflow.resumed",
      "workflow.aborted",
      "workflow.completed",
      "workflow.failed",
      "workflow.control.committed",
    ]);
    expect(facts.map(parseWorkflowSessionFact)).toEqual(facts);
  });

  it("round-trips a strict recovery root whatever run it recovered", () => {
    const paused = { ...control(), status: "paused" as const, frontier: [], attempts: [], phaseSections: { step: "review" } };
    const identity = { source: "recovered" as const, value: "workflow" };
    const root = buildWorkflowControlRecoveredFact({
      supersededThroughSeq: 7,
      degradationReasons: [{ kind: "malformed_fact", seq: 3 }],
      runtimeIdentity: { version: "0.0.7", buildId: "build" },
      identities: {
        workflow: identity,
        step: { source: "synthesized", value: "step" },
        attempt: { source: "recovered", value: "attempt" },
        conversation: { source: "recovered", value: "conversation" },
      },
      control: paused,
    });
    if (root.type !== "workflow.control.recovered") throw new Error("Expected recovery root");

    expect(root.version).toBe(16);
    expect(() => parseWorkflowSessionFact({ ...root, version: 15 })).toThrow("phaseSections");
    expect(parseWorkflowSessionFact(root)).toEqual(root);
    expect(() => parseWorkflowSessionFact({
      ...root,
      payload: { ...root.payload, runtimeIdentity: undefined },
    })).toThrow();
    const initial = control();
    const first = initial.attempts[0];
    if (!first) throw new Error("Expected pending attempt");
    const multiPending = { ...paused, attempts: [first, { ...first, id: "second", sequence: 2 }] };
    for (const recovered of [
      initial,
      multiPending,
      { ...paused, status: "completed" as const },
      { ...paused, status: "failed" as const },
      { ...paused, attempts: [{ ...first, state: { _tag: "running" as const } }] },
      { ...paused, status: "executing" as const, attempts: [{ ...first, state: { _tag: "running" as const } }] },
    ]) {
      const fact = { ...root, payload: { ...root.payload, control: recovered } };
      expect(parseWorkflowSessionFact(fact)).toEqual(fact);
    }
  });

  it("reads an identity adoption that a migration recorded, with the evidence it derives", () => {
    const prior = control().definitionIdentity;
    const adopted = { ...prior, personas: [{ personaName: "explorer", sha256: "c".repeat(64) }] };
    const fact = buildDefinitionIdentityMigratedFact("workflow-definition-identity-default-advisor-v1", prior, adopted);

    expect(fact.payload).toEqual({
      migrationId: "workflow-definition-identity-default-advisor-v1",
      reason: expect.any(String),
      prior,
      adopted,
      evidence: [{ component: "persona", personaName: "explorer", recorded: "<missing>", current: "c".repeat(64) }],
    });
    expect(parseWorkflowSessionFact(fact)).toEqual(fact);
  });

  it("admits a repeatable skill-content definition identity adoption fact", () => {
    const prior = { ...control().definitionIdentity, skills: [{ skillId: "step", sha256: "c".repeat(64) }] };
    const adopted = {
      ...prior,
      skills: prior.skills.map((skill) => ({ ...skill, sha256: "d".repeat(64) })),
    };
    const fact = buildDefinitionIdentityAdoptedFact(prior, adopted);

    expect(fact).toMatchObject({
      type: "workflow.definition_identity.adopted",
      version: 1,
      payload: {
        prior,
        adopted,
        evidence: [{ component: "skill", recorded: "c".repeat(64), current: "d".repeat(64) }],
      },
    });
    expect(parseWorkflowSessionFact(fact)).toEqual(fact);
  });

  it("admits facts from the existing pure workflow builders", () => {
    const workflow = loadedWorkflow({
      id: "workflow",
      name: "Workflow",
      phases: [{ phase: "step", brief: "Do the step work.", name: "step", writes: [] }],
    }, { filePath: "/definitions/workflow.yaml" });
    const skill = testSkill("step", { name: "Step", body: "Do the work." });
    const compilation = buildWorkflowCompilationFacts({
      workflow,
      agents: [testResolvedAgent("step", skill)],
      skills: [skill],
      attempts: [{
        id: "attempt", definitionId: "step", briefId: "step", workflowDefinitionId: "workflow", name: "Step",
        status: "pending", writes: [], resumeRevertCount: 0,
      }],
      userRequestSha256: hashContent("Do the work").sha256,
      worstCaseAttempts: 1,
      verification: null,
      warnings: [],
    });
    const handoffs = [
      buildHandoffWrittenFact({
        attemptId: "attempt", agentName: "Step", definitionId: "step", workflowDefinitionId: "workflow",
        content: { summary: "done" },
      }),
      buildHandoffValidatedFact({
        attemptId: "attempt", agentName: "Step", definitionId: "step", workflowDefinitionId: "workflow",
        status: "passed", issues: [],
      }),
    ];

    expect(compilation.map(({ type }) => type)).toEqual([
      "definition.loaded", "definition.hash_recorded",
      "definition.loaded", "definition.hash_recorded",
      "definition.loaded", "definition.hash_recorded",
      "workflow.compiled",
    ]);
    const facts = [...compilation, ...handoffs];
    expect(facts.map(parseWorkflowSessionFact)).toEqual(facts);
  });

  it("rejects invalid actors across owned workflow fact families", () => {
    expect(() => parseWorkflowSessionFact({
      type: "queue.deleted", version: 1, actor: "worker", payload: {},
    })).toThrow('["actor"]');
    expect(() => parseWorkflowSessionFact({
      type: "context.accumulated", version: 6, actor: "worker",
      payload: {
        entry: {
          entryId: "attempt", agentName: "Step", definitionId: "step", workflowDefinitionId: "workflow", recipientAttemptId: null,
          writes: [], timestamp: 1, handoff: {},
        },
      },
    })).toThrow('["actor"]');

    expect(() => parseWorkflowSessionFact({
      type: "definition.drift_rejected", version: 1, actor: "worker",
      payload: {
        workflowId: "workflow", latestSeq: 1,
        changes: [{ component: "version", recorded: "1", current: "2" }],
      },
    })).toThrow('["actor"]');
    expect(() => parseWorkflowSessionFact({
      ...buildHandoffWrittenFact({
        attemptId: "attempt", agentName: "Step", definitionId: "step", workflowDefinitionId: "workflow",
        content: {},
      }),
      actor: "flywheel",
    })).toThrow('["actor"]');
    expect(() => parseWorkflowSessionFact({
      ...buildHandoffValidatedFact({
        attemptId: "attempt", agentName: "Step", definitionId: "step", workflowDefinitionId: "workflow",
        status: "passed", issues: [],
      }),
      actor: "worker",
    })).toThrow('["actor"]');
  });

  it("reads a stored RECOVER and RESUME of encoding 13 as no progressed attempt and no reader, and re-encodes them at their version", () => {
    for (const [event, current] of [
      [{ type: "RECOVER" }, { type: "RECOVER", progressed: [] }],
      [{ type: "RESUME" }, { type: "RESUME", readers: {} }],
    ] as const) {
      const stored = { type: "workflow.control.committed", version: 13, actor: "flywheel", payload: { proposalId: "proposal", event } };
      const fact = parseWorkflowSessionFact(stored);
      if (fact.type !== "workflow.control.committed") throw new Error("Expected a committed fact");
      expect(committedWorkflowEvent(fact)).toEqual(current);
      expect<unknown>(buildWorkflowControlCommittedFact("proposal", committedWorkflowEvent(fact), 13)).toEqual(stored);
    }
    for (const event of [{ type: "RECOVER", progressed: ["attempt"] }, { type: "RESUME", readers: { report: { reads: ["node"], transient: true } } }] as const) {
      const current = buildWorkflowControlCommittedFact("proposal", event);
      if (current.type !== "workflow.control.committed") throw new Error("Expected a committed fact");
      expect(current.version).toBe(16);
      expect(committedWorkflowEvent(current)).toEqual(event);
    }
  });

  // Turn budgets came with encoding 15, control version 13, and attempt.failed
  // version 4. A stored fact of an earlier version still reads as before, and
  // its frozen shape refuses a budget, so an older build never meets one
  // there (PI-AGENT-019, ARCH-RUNTIME-003).
  it("reads facts from before turn budgets as before, refuses a budget in them, and records budgets only at the current versions", () => {
    const budgeted = { ...control(), attempts: control().attempts.map((attempt) => ({ ...attempt, state: { _tag: "failed" as const, reason: "spent", budgetEnded: true as const }, turnBudget: "none" as const })) };
    const initialized = buildWorkflowControlInitializedFact(budgeted);
    expect(parseWorkflowSessionFact(initialized)).toEqual(initialized);
    expect(() => parseWorkflowSessionFact({ ...initialized, version: 12 })).toThrow();
    const before = { ...initialized, version: 12, payload: { control: { ...initialized.payload.control, attempts: control().attempts } } };
    expect<unknown>(parseWorkflowSessionFact(before)).toEqual(before);

    for (const event of [
      { type: "ATTEMPT_STARTED", attemptId: "attempt", conversationId: "conversation", turnBudget: 40 },
      { type: "RESUME", readers: {}, turnBudget: "none" },
      { type: "ATTEMPT_FAILED", failure: { attemptId: "attempt", kind: "missing_handoff", reason: "spent", conversationId: "conversation", budgetEnded: true } },
    ] as const) {
      const current = buildWorkflowControlCommittedFact("proposal", event);
      expect(current.version).toBe(16);
      expect(parseWorkflowSessionFact(current)).toEqual(current);
      expect(parseWorkflowSessionFact({ ...current, version: 15 }).version).toBe(15);
      expect(() => parseWorkflowSessionFact({ ...current, version: 14 })).toThrow();
    }
    const stored = { type: "workflow.control.committed", version: 14, actor: "flywheel", payload: { proposalId: "proposal", event: { type: "ATTEMPT_STARTED", attemptId: "attempt", conversationId: "conversation" } } } as const;
    const fact = parseWorkflowSessionFact(stored);
    if (fact.type !== "workflow.control.committed") throw new Error("Expected a committed fact");
    expect(committedWorkflowEvent(fact)).toEqual(stored.payload.event);
    expect<unknown>(buildWorkflowControlCommittedFact("proposal", committedWorkflowEvent(fact), 14)).toEqual(stored);

    const failed = buildAttemptFailedFact({ attemptId: "step", kind: "missing_handoff", reason: "spent", budgetEnded: true }, 15);
    expect(failed).toEqual({ type: "attempt.failed", version: 4, actor: "flywheel", payload: { attemptId: "step", kind: "missing_handoff", reason: "spent", budgetEnded: true } });
    expect(buildAttemptFailedFact({ attemptId: "step", kind: "missing_handoff", reason: "spent", budgetEnded: true }, 14).version).toBe(3);
    expect(() => parseWorkflowSessionFact({ ...failed, version: 3 })).toThrow();
  });

  // Work that did not land came with encoding 16 and attempt.failed version 5.
  it("records work that did not land only at the current versions", () => {
    const unlanded = { reason: "src/a.ts still conflicts", files: ["src/a.ts"], kept: "refs/kept/1" };
    for (const kind of ["work_not_landed", "context_overflow"] as const) {
      const failure = { attemptId: "attempt", conversationId: "conversation", kind, reason: "lost", unlanded };
      const committed = buildWorkflowControlCommittedFact("proposal", { type: "ATTEMPT_FAILED", failure });
      expect(parseWorkflowSessionFact(committed)).toEqual(committed);
      expect(() => parseWorkflowSessionFact({ ...committed, version: 15 })).toThrow();
      const failed = buildAttemptFailedFact(failure);
      expect(parseWorkflowSessionFact(failed)).toEqual({ type: "attempt.failed", version: 5, actor: "flywheel", payload: { attemptId: "attempt", kind, reason: "lost", unlanded } });
      expect(() => parseWorkflowSessionFact({ ...failed, version: 4 })).toThrow();
    }
  });

  it("admits queue deletion but rejects excess properties and unregistered fact versions", () => {
    expect(parseWorkflowSessionFact({ type: "queue.deleted", version: 1, actor: "flywheel", payload: {} }).type).toBe("queue.deleted");

    expect(() => parseWorkflowSessionFact({
      type: "attempt.started", version: 1, actor: "flywheel", payload: { attemptId: "attempt", excess: true },
    })).toThrow('["excess"]');
    const malformedStep = {
      id: "attempt", definitionId: "step", briefId: "step", workflowDefinitionId: "workflow", name: "Step",
      status: "pending", writes: [], resumeRevertCount: 0, reads: ["legacy"],
    } as const;
    for (const fact of [
      {
        type: "definition.loaded", version: 9, actor: "flywheel",
        payload: { kind: "workflow", id: "workflow", definition: { id: "workflow", name: "Workflow", phases: [{ phase: "step", brief: "Do it.", name: "Step", retired: ["legacy"] }] } },
      },
      {
        type: "workflow.compiled", version: 11, actor: "flywheel",
        payload: {
          workflowDefinitionId: "workflow", workflowName: "Workflow", userRequestArtifactId: "user-request",
          userRequestSha256: "a".repeat(64), definitionIds: ["step"], skillIds: [], attempts: [], worstCaseAttempts: 1, verification: null, warnings: [], userDescription: "duplicate request bytes",
        },
      },
      {
        type: "queue.created", version: 10, actor: "flywheel",
        payload: { rows: { attempts: [malformedStep], cursor: 0, status: "idle", mutationLog: [] } },
      },
      {
        type: "workflow.control.initialized", version: 14, actor: "flywheel",
        payload: { control: { ...control(), aggregateSeq: 1, reads: ["legacy"] } },
      },
      {
        type: "workflow.control.committed", version: 16, actor: "flywheel",
        payload: { proposalId: "proposal", event: { type: "START", reads: ["legacy"] } },
      },
      {
        type: "workflow.reassessed", version: 3, actor: "flywheel",
        payload: { proposalId: "proposal", changes: [{ kind: "drop_item", repeatNodeId: "node", itemId: "item", reason: "obsolete", reads: ["legacy"] }] },
      },
    ] as const) {
      expect(() => parseWorkflowSessionFact(fact)).toThrow(/\["(?:retired|userDescription|reads)"\]/);
    }
    for (const [type, version] of [
      ["unknown", 1], ["context.accumulated", 5], ["definition.loaded", 8], ["workflow.compiled", 10],
      ["queue.created", 9], ["queue.mutated", 9], ["workflow.control.initialized", 11],
      ["workflow.control.committed", 12], ["workflow.reassessed", 2],
    ] as const) {
      expect(() => parseWorkflowSessionFact({ type, version, actor: "flywheel", payload: {} }))
        .toThrow(`unknown fact ${type}@${version}; not registered`);
    }
  });
});
