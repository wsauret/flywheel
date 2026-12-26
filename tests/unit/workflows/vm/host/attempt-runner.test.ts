import { describe, expect, it } from "bun:test";
import { InvariantViolation } from "../../../../../src/infra/guards/invariant.js";
import { HandoffError } from "../../../../../src/workflows/context-bundle/handoff-errors.js";
import { createContextAccumulator } from "../../../../../src/workflows/context-bundle/context.js";
import type { ResolvedAgent } from "../../../../../src/workflows/definitions/agent-resolution.js";
import {
  createAttemptExecutor,
  type AttemptExecutorDeps,
  type AttemptRunOutcome,
} from "../../../../../src/workflows/vm/host/attempt-runner.js";
import { testResolvedAgent } from "../../../../helpers/skill-fixtures.js";
import {
  attempt,
  binding,
  committedControl,
  completed,
  deps,
  reassessAttempt,
  run,
  workerReturning,
  workSkill,
} from "../attempt-runner-test-support.js";
import { EVERY_CAPABILITY, UNWRITTEN_SCRATCH } from "../../../../helpers/attempt-brief.js";

/** The type of the items that the reassess agent corrects. */
const itemType = {
  type: "object",
  fields: {
    id: { type: "string", description: "The item id." },
    goal: { type: "string", description: "What the item delivers." },
  },
} as const;

function expectFailure(outcome: AttemptRunOutcome): Exclude<AttemptRunOutcome, { kind: "success" }> {
  if (outcome.kind === "success") throw new Error("Expected failure");
  return outcome;
}

/** Every reassessment test drives the same position through the reassess
 *  slot contract; only the output and control differ. */
const reassessBindings: ReadonlyMap<string, ResolvedAgent> = new Map([[
  binding.definitionId,
  testResolvedAgent("work", workSkill, {
    reassess: itemType,
    writes: [{ id: "artifact", lifetime: "transient" }],
  }),
]]);

describe("attempt runner outcomes", () => {
  // The mark lets an explicit Resume run the agent again with no budget (PI-AGENT-019).
  it("marks a missing handoff after a run that ended at its budget, and no other", async () => {
    const ordinary = expectFailure(await run({ worker: workerReturning({ ...completed(null), toolUses: 2 }) }));
    expect(ordinary).toMatchObject({
      kind: "missing_handoff",
      attemptId: attempt.attemptId,
      conversationId: "conversation-1",
      toolUses: 2,
    });
    expect(ordinary).not.toHaveProperty("budgetEnded");
    expect(expectFailure(await run({ worker: workerReturning({ output: "completed", budgetEnded: true, handoffContent: null, durationMs: 1 }) }))).toMatchObject({ kind: "missing_handoff", budgetEnded: true });
  });

  it.each([
    ["context overflow", async () => ({ output: "context_overflow", handoffContent: null, durationMs: 1 } as const), "context_overflow", "context overflow"],
    ["transient worker failure", async () => ({
      output: "failed",
      handoffContent: null,
      durationMs: 1,
      failureKind: "transient_disconnect",
      failureMessage: "Provider disconnected",
      failureDetail: "stream closed before completion",
    } as const), "transient", "provider not responding"],
    ["fatal worker failure", async () => { throw Object.assign(new Error("Invalid API key"), { status: 401 }); }, "fatal", "Invalid API key"],
    ["invariant worker failure", async () => { throw new InvariantViolation({ kind: "schema-mismatch", eventType: "test", eventPosition: 1, aggregateId: "test", detail: "broken" }); }, "fatal", "Flywheel error: schema-mismatch: broken"],
    ["unknown worker failure", async () => { throw new Error("surprising failure"); }, "fatal", "surprising failure"],
    ["generic handoff failure", async () => { throw new HandoffError("handoff contract failed"); }, "handoff", "agent handoff failed"],
  ] satisfies ReadonlyArray<readonly [string, AttemptExecutorDeps["worker"], Exclude<AttemptRunOutcome["kind"], "success">, string]>)(
    "maps %s",
    async (_name, worker, expectedKind, reason) => {
      const failure = expectFailure(await run({ worker: async (...args) => {
        await args[1](EVERY_CAPABILITY, UNWRITTEN_SCRATCH);
        args[4]?.toolUses(3);
        const execute: AttemptExecutorDeps["worker"] = worker;
        return execute(...args);
      } }));
      expect(failure.kind).toBe(expectedKind);
      expect(failure.toolUses).toBe(3);
      expect(failure.reason).toStartWith(reason);
    },
  );

  it("states a refused request in plain words, with the provider's own text beside them", async () => {
    const failure = expectFailure(await run({ worker: workerReturning({
      output: "failed", handoffContent: null, durationMs: 1, failureKind: "api_error",
      failureMessage: "The provider rejected the request.", failureDetail: "400 {}", providerDetail: "400 The request was rejected by the model provider.",
    }) }));
    expect(failure).toMatchObject({ kind: "fatal", reason: "The provider rejected the request.", providerDetail: "400 The request was rejected by the model provider." });
  });

  it.each([
    ["a handoff", async () => completed({ summary: "done" }), "work_not_landed", ""],
    ["no handoff", async () => completed(null), "work_not_landed", ""],
    ["a broken handoff contract", async () => { throw new HandoffError("handoff contract failed"); }, "work_not_landed", ""],
    ["an overflow", async () => ({ output: "context_overflow", handoffContent: null, durationMs: 1 } as const), "context_overflow", "context overflow - the agent's conversation outgrew the model's context window. "],
    ["another failure", async () => { throw new Error("surprising failure."); }, "fatal", "surprising failure. "],
  ] satisfies ReadonlyArray<readonly [string, AttemptExecutorDeps["worker"], AttemptRunOutcome["kind"], string]>)("fails an attempt whose work did not land after %s, with the reason, the files, and the kept copy", async (_name, worker, kind, lead) => {
    const unlanded = { reason: "src/a.ts still conflicts", files: ["src/a.ts"], kept: "refs/kept/1" };
    const failure = expectFailure(await run({ worker: async (...args) => {
      args[4]?.unlanded(unlanded);
      const execute: AttemptExecutorDeps["worker"] = worker;
      return execute(...args);
    } }));
    expect(failure).toMatchObject({ kind, unlanded, reason: `${lead}The file changes did not reach the project: src/a.ts still conflicts. Files: src/a.ts. Flywheel kept the changes as refs/kept/1.` });
  });

  it("maps a reassessment output to a proposal without applying it", async () => {
    const item = { id: "p2", goal: "Second, revised" };
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning(completed({ summary: "Replace p2.", changes: [{ action: "replace", item_id: "p2", item }] })),
    }, reassessAttempt);

    expect(outcome).toMatchObject({
      kind: "success",
      reassessment: {
        proposalId: "attempt-1:reassessment",
        ownerNodeId: reassessAttempt.logicalNodeId,
        reason: "Replace p2.",
        changes: [{ kind: "replace_item", itemId: "p2", item }],
      },
    });
  });

  it("delivers a reassessment whose correction ran out without a plan change when no change can apply", async () => {
    const refused = [{ path: "summary", message: "too short" }];
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning({ ...completed({ summary: "Drop the last item.", changes: [{ action: "drop", item_id: "p9" }] }), handoffIssues: refused }),
    }, reassessAttempt);

    expect(outcome).toMatchObject({
      kind: "success",
      reassessment: null,
      issues: [...refused, { path: "changes.0.item_id", message: expect.stringContaining("this change was left out") }],
    });
  });

  it("names each left-out change of a delivered reassessment by the place the agent gave it", async () => {
    // The first change fails, and leaving it out breaks the third change,
    // which replaces the item that the first change added; the second change
    // applies.
    const replaceAdded = { action: "replace", item_id: "p1", item: { id: "p1c", goal: "Revised" } };
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning({ ...completed({
        summary: "Drop the third item and revise the plan.",
        changes: [{ action: "replace", item_id: "p2", item: { id: "p1", goal: "Clash" } }, { action: "drop", item_id: "p3" }, replaceAdded],
      }), handoffIssues: [{ path: "summary", message: "too short" }] }),
    }, reassessAttempt);

    expect(outcome).toMatchObject({
      kind: "success",
      reassessment: { changes: [{ kind: "drop_item", itemId: "p3" }] },
      issues: [
        { path: "summary" },
        { path: "changes.0.item.id", message: expect.stringContaining("this change was left out") },
        { path: "changes.2.item_id", message: expect.stringContaining("this change was left out"), hint: `change: ${JSON.stringify(replaceAdded)}` },
      ],
    });
  });

  it("applies a valid change of a delivered reassessment whose other fields fail their contract", async () => {
    const refused = [{ path: "files_modified", message: "Expected array, got 3" }];
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning({ ...completed({
        summary: "Revise the second item.",
        files_modified: 3,
        changes: [{ action: "replace", item_id: "p2", item: { id: "p2", goal: "Second, revised" } }],
      }), handoffIssues: refused }),
    }, reassessAttempt);

    expect(outcome).toMatchObject({ kind: "success", reassessment: { changes: [{ kind: "replace_item" }] }, issues: refused });
  });

  it("delivers a reassessment with no plan change when its reason cannot be read", async () => {
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning({ ...completed({
        changes: [{ action: "replace", item_id: "p2", item: { id: "p2", goal: "Second, revised" } }],
      }), handoffIssues: [{ path: "summary", message: "Missing key" }] }),
    }, reassessAttempt);

    expect(outcome).toMatchObject({
      kind: "success",
      reassessment: null,
      issues: [{ path: "summary" }, { path: "changes", message: expect.stringContaining("no change was applied, so the remaining items stay as they are, because summary:") }],
    });
  });

  it("delivers a handoff whose correction ran out, with each list a later phase needs salvaged and every other field as sent", async () => {
    const studied = testResolvedAgent("work", workSkill, {
      countedLists: ["sources", "targets"],
      admittedLists: ["exclusions"],
      output: {
        fields: {
          sources: { type: "list", max: 2, unique: "url", description: "Sources.", of: { type: "object", fields: { url: { type: "string" } } } },
          targets: { type: "list", description: "Targets.", of: { type: "string" } },
          exclusions: { type: "list", max: 1, description: "Exclusions.", of: { type: "string" } },
          notes: { type: "list", max: 1, description: "Notes.", of: { type: "string" } },
        },
      },
    });
    const content = {
      summary: "Studied it.",
      sources: [{ url: "a" }, { url: "a" }, { link: "b" }, { url: "c" }, { url: "d" }],
      targets: "every module",
      exclusions: ["x", 7, "y"],
      notes: ["one", "two"],
    };
    const outcome = await run({
      resolvedAgents: new Map([[studied.definitionId, studied]]),
      worker: workerReturning({ ...completed(content), handoffIssues: [{ path: "notes", message: "Expected a value with a length of at most 1" }] }),
    });

    expect(outcome).toMatchObject({
      kind: "success",
      handoff: { summary: "Studied it.", sources: [{ url: "a" }, { url: "c" }], targets: [], exclusions: ["x", "y"], notes: ["one", "two"] },
      issues: [
        { path: "notes", message: "Expected a value with a length of at most 1" },
        { path: "sources.1", message: 'the item was left out because an earlier item has the same "url"', hint: 'item: {"url":"a"}' },
        { path: "sources.2", message: expect.stringContaining("the item was left out because url: Missing key"), hint: 'item: {"link":"b"}' },
        { path: "sources.4", message: "the item was left out because the list holds at most 2 items", hint: 'item: {"url":"d"}' },
        { path: "targets", message: "the value is not a list, so it was read as an empty list", hint: 'value: "every module"' },
        { path: "exclusions.1", message: expect.stringContaining("the item was left out because it:"), hint: "item: 7" },
      ],
    });
  });

  it("returns a repairable issue when a drop names no remaining item", async () => {
    const content = { summary: "Drop an item that does not exist.", changes: [{ action: "drop", item_id: "p9" }] };
    const outcome = await run({
      resolvedAgents: reassessBindings,
      worker: workerReturning(completed(content)),
    }, reassessAttempt);

    expect(outcome).toMatchObject({
      kind: "invalid_handoff",
      content,
      issues: [{ path: "changes.0.item_id", message: 'Item id "p9" names no item this change can act on' }],
    });
  });

  it("reads committed control once for a reassessment that confirms the remaining items", async () => {
    let controlReads = 0;
    const runner = createAttemptExecutor(deps({
      resolvedAgents: reassessBindings,
      worker: workerReturning(completed({
        summary: "The remaining work is correct.",
        changes: [],
      })),
    }));
    const outcome = await runner.run(reassessAttempt, {
      conversationId: "conversation-1",
      signal: new AbortController().signal,
      committedControl: () => {
        controlReads += 1;
        return committedControl();
      },
      conversationsOf: async () => [],
    });

    expect(outcome).toMatchObject({ kind: "success", reassessment: null });
    expect(controlReads).toBe(1);
  });
});

describe("attempt runner boundaries", () => {
  it("names every conversation of each prior writer that the host reports for its file edits", async () => {
    const context = createContextAccumulator();
    context.seedInput({ workflowDefinitionId: "workflow", userRequest: "Implement secure login.", timestamp: 1 });
    context.accumulate({
      entryId: "phase-attempt", agentName: "Implement", definitionId: "work", workflowDefinitionId: "workflow",
      recipientAttemptId: null, writes: [{ id: "artifact", lifetime: "transient" }], timestamp: 2,
      handoff: { summary: "done", files_modified: ["src/login.ts"] },
    });
    const writers: Parameters<NonNullable<AttemptExecutorDeps["buildArtifactContext"]>>[0][] = [];
    const runner = createAttemptExecutor(deps({
      context: { getContext: async (recipient) => context.getContext(recipient) },
      buildArtifactContext: async (received) => { writers.push(received); return { fileEdits: null, currentFiles: null }; },
    }));
    const outcome = await runner.run(attempt, {
      conversationId: "conversation-1",
      signal: new AbortController().signal,
      committedControl,
      conversationsOf: async (attemptId) => attemptId === "phase-attempt" ? ["conversation-overflowed", "conversation-implement"] : [],
    });
    expect(outcome).toMatchObject({ kind: "success" });
    expect(writers).toEqual([[{ agentName: "Implement", conversationIds: ["conversation-overflowed", "conversation-implement"], handoffs: [{ summary: "done", files_modified: ["src/login.ts"] }] }]]);
  });

  it("awaits invocation accounting before the worker", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    let accountingStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { accountingStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = run({
      recordInvocation: async () => {
        order.push("accounting-start");
        accountingStarted?.();
        await gate;
        order.push("accounting-done");
      },
      worker: async (_step, brief) => {
        await brief(EVERY_CAPABILITY, UNWRITTEN_SCRATCH);
        order.push("worker");
        return completed();
      },
    });
    await started;
    expect(order).toEqual(["accounting-start"]);
    release?.();
    const outcome = await pending;
    expect(order).toEqual(["accounting-start", "accounting-done", "worker"]);
    expect(outcome).toMatchObject({ kind: "success" });
  });

  it("rejects an aborted turn only after the worker promise settles", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const started = Promise.withResolvers<AbortSignal>();
    const unwinding = Promise.withResolvers<void>();
    const runner = createAttemptExecutor(deps({
      worker: async (_step, brief, signal) => {
        await brief(EVERY_CAPABILITY, UNWRITTEN_SCRATCH);
        started.resolve(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await unwinding.promise;
        order.push("worker-settled");
        throw signal.reason;
      },
    }));
    const pending = runner.run(attempt, {
      conversationId: "conversation-1",
      signal: controller.signal,
      committedControl,
      conversationsOf: async () => [],
    });
    const settled = pending.then(() => order.push("run-settled"), () => order.push("run-settled"));
    expect(await started.promise).toBe(controller.signal);
    const reason = new Error("operator abort");
    controller.abort(reason);
    await Bun.sleep(0);
    expect(order).toEqual([]);

    unwinding.resolve();
    await expect(pending).rejects.toBe(reason);
    await settled;
    expect(order).toEqual(["worker-settled", "run-settled"]);
  });

});