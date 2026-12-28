import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Schema } from "effect";
import type { FieldMap } from "../../../../src/workflows/output-contract/grammar.js";
import { requireReducer } from "../../../../src/workflows/reducers/registry.js";
import { parseWorkflowSessionFact } from "../../../../src/workflows/vm/facts/session-facts.js";
import { queuedAttempts, worstCaseAttempts } from "../../../../src/workflows/vm/graph/structural-admission.js";
import { nodeById, nodeOutput } from "../../../../src/workflows/vm/graph/node-outputs.js";
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution.js";
import { compileWorkflowControl, launchGuardrailLimits } from "../../../../src/workflows/vm/compile/compile.js";
import { verifyAuthoredWorkflow } from "../../../../src/workflows/vm/compile/verify.js";
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js";
import type { AccumulatedContext } from "../../../../src/workflows/context-bundle/context.js";
import type { WorkflowVmHostDeps, WorkflowVmStartMode } from "../../../../src/workflows/vm/host/host-types.js";
import { loadedWorkflow } from "../../../helpers/workflow-files.js";
import { mapSkills } from "./_map-fixtures.js";
import { mapHost, SqliteVmDriver } from "./_sqlite-vm-driver.js";

// Loops whose results decide the next round's work: a plan phase picks the
// targets of each round, and a list over them runs inside the repeat.

const drivers: SqliteVmDriver[] = [];

afterEach(() => {
  for (const driver of drivers.splice(0)) driver.close();
});

interface Handoff { readonly [key: string]: unknown }
/** One agent's answer: its handoff, which `delivered` marks as delivered
 *  with unresolved issues, or a failure. */
type Answer = { readonly handoff: Handoff; readonly delivered?: true } | "fail";
/** An authored workflow document, which the loader decodes. */
interface WorkflowDocument { readonly id: string; readonly name: string; readonly phases: readonly object[]; readonly input?: object; readonly guardrails?: object }
// A type alias, so the launch input stays assignable to its JSON contract.
type Areas = { readonly areas: readonly { readonly area: string }[] };
type Script = (definitionId: string, key: string | null, round: number) => Answer;

const roundOf = (attemptId: string) => Number(/:round:(\d+)/.exec(attemptId)?.[1] ?? 0);

/** Run a workflow through the production host. Each agent reads its context
 *  as an attempt does, and `script` answers it. */
async function run(document: WorkflowDocument, script: Script, input?: Areas) {
  const vm = new SqliteVmDriver({ workflow: loadedWorkflow(document), skills: mapSkills, ...(input === undefined ? {} : { input }) });
  drivers.push(vm);
  await vm.initialize();
  return { vm, ...await drive(vm, "launch", script) };
}

/** Run the workflow of `vm` from `mode` until nothing more can run. */
async function drive(vm: SqliteVmDriver, mode: WorkflowVmStartMode, script: Script) {
  const seen = new Map<string, AccumulatedContext>();
  const agents = resolveWorkflowAgents(vm.workflow);
  const answer: WorkflowVmHostDeps["attemptRunner"]["run"] = async (attempt, active) => {
    const reads = agents.get(attempt.definitionId)?.reads ?? [];
    seen.set(attempt.attemptId, await vm.workflowStores().contextStore.getContext({ nodeId: attempt.logicalNodeId, scope: attempt.scope, reads }));
    const key = attempt.scope._tag === "item" ? attempt.scope.key : null;
    const reply = script(attempt.definitionId, key, roundOf(attempt.attemptId));
    if (reply === "fail") {
      return { kind: "invalid_handoff", attemptId: attempt.attemptId, conversationId: active.conversationId, reason: "no summary", content: {}, issues: [{ path: "summary", message: "missing" }] };
    }
    const handoff = { summary: `${attempt.definitionId} ${key ?? ""}`, ...reply.handoff };
    return {
      kind: "success", attemptId: attempt.attemptId, conversationId: active.conversationId, handoff, reassessment: null,
      ...(reply.delivered ? { issues: [{ path: "entries.0.evidence", message: "quote occurs in no completed tool result" }] } : {}),
    };
  };
  const result = await mapHost(vm, mode, answer).run();
  return { seen, result };
}

const targetList = { type: "list", max: 3, unique: "id", of: { type: "object", fields: { id: { type: "string" } } } } as const;

describe("a repeat that switches lists", () => {
  const fix = { phase: "fix", brief: "Repair.", over: { first: "input.areas", next: "verify.open" } };
  const verify = { phase: "verify", brief: "Verify.", output: { fields: { open: targetList } } };
  const loop = (max: number): WorkflowDocument => ({
    id: "repairs", name: "Repairs",
    input: { fields: { areas: { type: "list", max: 1, unique: "area", of: { type: "object", fields: { area: { type: "string" } } } } } },
    phases: [{ repeat: { while: "verify.open", max }, phases: [fix, verify] }],
  });

  it.each([0, 1])("prices and expands the previous output after %i launch items", async (count) => {
    const input = { areas: [{ area: "north" }].slice(0, count) };
    const workflow = loadedWorkflow(loop(2), { layer: "session" });
    const vm = new SqliteVmDriver({ workflow, skills: mapSkills, input });
    drivers.push(vm);
    await vm.initialize();
    expect(vm.committed.guardrails.maxAttempts).toBe(count + 2 + targetList.max);
    expect(queuedAttempts(vm.committed)).toBe(count + 2 + targetList.max);
    expect(worstCaseAttempts(vm.committed)).toBe(count + 2 + targetList.max);
    const once = loadedWorkflow(loop(1), { layer: "session" });
    expect(worstCaseAttempts(compileWorkflowControl(once, resolveWorkflowAgents(once), { skills: mapSkills }, launchGuardrailLimits(once, 50), input))).toBe(count + 1);
    const open = ["a", "b", "c"].map(id => ({ id }));
    for (const handoff of [...input.areas.map(() => ({})), { open }, ...open.map(() => ({})), { open: [] }]) {
      await vm.startAttempt("after");
      await vm.completeAttempt("after", { summary: "Done.", ...handoff });
    }
    const live = vm.state.context.committed;
    expect(live.attempts.filter(a => a.definitionId === "fix").map(a => a.item)).toEqual([...input.areas, ...open]);
    expect(replayWorkflowControl(vm.events())).toEqual(live);
    const root = vm.events().find(event => event.type === "workflow.control.initialized");
    if (!root) throw new Error("Missing initialized root");
    const { type, actor, payload, version } = root;
    expect(parseWorkflowSessionFact({ type, actor, payload, version }).version).toBe(16);
    expect(parseWorkflowSessionFact({ type, actor, payload, version: 15 }).payload).toEqual(payload);
    expect(() => parseWorkflowSessionFact({ type, actor, payload, version: 14 })).toThrow("next");
  });

  it.each(["left.open", "tail.items"])("reads the previous round's %s without reading the whole repeat", async (next) => {
    const phases = [
      { ...fix, over: { ...fix.over, next } },
      { phase: "agents", agents: [
        { agent: "left", brief: "List.", output: verify.output },
        { agent: "right", brief: "Check." },
      ] },
      { phase: "head", brief: "Inspect.", over: "left.open" },
      { phase: "tail", brief: "Report.", over: "head" },
      verify,
    ];
    const document = { ...loop(2), phases: [{ repeat: { while: "verify.open", max: 2 }, phases }] };
    const repairs: (string | null)[] = [];
    const { result } = await run(document, (phase, key, round) => {
      if (phase === "fix") repairs.push(key);
      if (phase === "left") return { handoff: { open: [{ id: `work-${round}` }] } };
      return { handoff: phase === "verify" ? { open: [{ id: "continue" }] } : {} };
    }, { areas: [] });
    expect(result.kind).toBe("completed");
    expect(repairs).toEqual(["work-1"]);
  });

  it("resumes a failed first repair with fresh outputs from each previous round of the new run", async () => {
    const script = (suffix: string): Script => (phase, key, round) => {
      if (phase === "verify") return { handoff: { open: round < 3 ? [{ id: `${suffix}${round}` }] : [] } };
      return key === "north" && suffix === "old" ? "fail" : { handoff: {} };
    };
    const { vm, result } = await run(loop(3), script("old"), { areas: [{ area: "north" }] });
    expect(result.kind).toBe("failed");
    expect((await drive(vm, "operator_resume", script("new"))).result.kind).toBe("completed");
    const control = replayWorkflowControl(vm.events());
    const rerun = control.attempts.filter(a => a.definitionId === "fix" && a.logicalNodeId.includes(":run:2:"));
    expect(rerun.map(a => a.item)).toEqual([{ area: "north" }, { id: "new1" }, { id: "new2" }]);
  });

  it.each([true, false])("stops on a skipped evaluator but refuses a skipped list source (evaluator: %s)", async (evaluator) => {
    const phases = [
      fix,
      { phase: "gate", brief: "Check.", output: { fields: { go: { type: "string" }, more: { type: "string" } } } },
      { ...verify, if: "gate.go" },
    ];
    const document = { ...loop(2), phases: [{ repeat: { while: evaluator ? "verify.open" : "gate.more", max: 2 }, phases }] };
    const { vm, result } = await run(document, () => ({ handoff: { go: "", more: "yes" } }), { areas: [] });
    expect(result.kind).toBe(evaluator ? "completed" : "failed");
    const refused = vm.events().filter(event => event.type === "group.expansion_rejected");
    expect(refused.map(event => event.payload.reason)).toEqual(evaluator ? [] : [expect.stringContaining("is not a list")]);
  });
});

/** A repeat whose plan picks the targets of each round and whose check
 *  phase runs over them with `join`. */
const plannedLoop = (join: { readonly reducer: string; readonly with?: object }, check: FieldMap = { verdict: { type: "string" } }): WorkflowDocument => ({
  id: "planned",
  name: "Planned",
  phases: [
    {
      repeat: { while: "plan.targets", max: 3 },
      phases: [
        { phase: "plan", brief: "Pick the targets.", output: { summary: "The plan.", fields: { targets: targetList } } },
        { phase: "check", over: "plan.targets", label: "id", brief: "Check the target.", output: { summary: "The check.", fields: check }, join },
      ],
    },
    { phase: "report", brief: "Report.", output: { summary: "The report." } },
  ],
});

describe("a list inside a while repeat", () => {
  it.each([
    ["collect", { reducer: "collect" }],
    ["top", { reducer: "top", with: { items: "verdicts", by: "score", count: 1, order: "desc" } }],
  ] as const)("runs rounds after the first with a %s join, and gives its agents no earlier-round report", async (_name, join) => {
    const plans = [["a", "b"], ["c"], []];
    const document = join.reducer === "top" ? plannedLoop(join, { verdicts: { type: "list", max: 1, of: { type: "object", fields: { score: { type: "number" } } } } }) : plannedLoop(join);
    const { vm, seen, result } = await run(document, (definitionId, key, round) => {
      if (definitionId === "plan") return { handoff: { targets: (plans[round - 1] ?? []).map((id) => ({ id })) } };
      if (definitionId === "check") return { handoff: join.reducer === "top" ? { verdicts: [{ score: 1 }] } : { verdict: `checked ${key}` } };
      return { handoff: {} };
    });
    expect(result.kind).toBe("completed");
    expect(vm.events().filter(({ type }) => type === "group.settled")).toHaveLength(3);
    const round2 = [...seen.entries()].find(([id]) => id.includes(":round:2") && id.includes(":item:"));
    expect(round2?.[1].earlierRounds).toEqual([]);
  });
});

const entryList = { type: "list", max: 3, unique: "item", of: { type: "object", fields: { item: { type: "string" }, status: { type: "enum", values: ["explained", "unclear"] }, evidence: { type: "string" } } } } as const;

/** Map, then go deeper: a sweep over the areas, a repeat whose plan picks
 *  the unclear items and whose deepen phase folds them into one record
 *  seeded by the sweep, then a report and a test of each mapped item. */
const sweepPhase = { phase: "sweep", over: "input.areas", label: "area", brief: "Map the area.", output: { summary: "The map.", fields: { entries: entryList } }, join: { reducer: "dedupe", with: { items: "entries", by: "item" } } };
const planPhase = { phase: "plan", brief: "Pick the unclear items.", output: { summary: "The plan.", fields: { targets: { type: "list", max: 3, unique: "item", of: { type: "object", fields: { item: { type: "string" } } } } } } };
const deepenPhase = (seed: string) => ({ phase: "deepen", over: "plan.targets", label: "item", brief: "Answer the item.", output: { summary: "The answer.", fields: { entries: entryList } }, join: { reducer: "latest", with: { items: "entries", by: "item", seed } } });
const reportPhase = { phase: "report", brief: "Report the map.", output: { summary: "The report." } };
const testPhase = (over: string) => ({ phase: "test", over, label: "item", brief: "Test the item.", output: { summary: "The test.", fields: { verdict: { type: "string" } } } });

/** The map loop with a seed, a test over `testOver`, and at most `rounds`
 *  rounds. */
const mapLoopWith = (seed: string, testOver: string, rounds = 3): WorkflowDocument => ({
  id: "map-loop",
  name: "Map loop",
  guardrails: { max_attempts: 100 },
  input: { fields: { areas: { type: "list", max: 2, unique: "area", of: { type: "object", fields: { area: { type: "string" } } } } } },
  phases: [sweepPhase, { repeat: { while: "plan.targets", max: rounds }, phases: [planPhase, deepenPhase(seed)] }, reportPhase, testPhase(testOver)],
});
const mapLoop = mapLoopWith("sweep.kept", "deepen.items");

type Status = "explained" | "unclear";
const e = (item: string, status: Status, evidence: string) => ({ item, status, evidence });
const SWEEP = new Map([
  ["north", [e("A", "explained", "A@sweep"), e("B", "unclear", "B@sweep")]],
  ["south", [e("D", "unclear", "D@sweep"), e("E", "unclear", "E@sweep")]],
]);
// Round 4 is the last that the repeat allows, so its plan's check stops the
// repeat and its deepen agents never run.
const PLAN = [["B", "D", "F"], ["C", "D", "G"], ["D"], ["E"]];

/** The scenario: A is only swept, and the south sweep failed its contract
 *  checks. In round 1, B's agent explains B, finds C, and mentions D, which
 *  it was not scheduled on, and F, whose own agent fails. In round 2, C is
 *  deepened, D's answer fails its contract, and G's agent fails with no
 *  report of G. In round 3, D is answered again. */
const scenario: Script = (definitionId, key, round) => {
  if (definitionId === "sweep") return key === "south" ? { handoff: { entries: SWEEP.get(key) ?? [] }, delivered: true } : { handoff: { entries: SWEEP.get(key ?? "") ?? [] } };
  if (definitionId === "plan") return { handoff: { targets: (PLAN[round - 1] ?? []).map((item) => ({ item })) } };
  if (definitionId === "deepen") {
    if (round === 1 && key === "B") return { handoff: { entries: [e("B", "explained", "B@r1"), e("C", "unclear", "C@r1"), e("D", "explained", "D@r1 by B"), e("F", "unclear", "F@r1 by B")] } };
    if (round === 2 && key === "D") return { handoff: { entries: [e("D", "explained", "D@r2 unproven")] }, delivered: true };
    if (key === "F" || key === "G" || round === 4) return "fail";
    return { handoff: { entries: [e(key ?? "", (round === 2 && key === "C") || round === 3 ? "explained" : "unclear", `${key}@r${round}`)] } };
  }
  if (definitionId === "test") return { handoff: { verdict: `tested ${key}` } };
  return { handoff: {} };
};

const decodeReducer = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, version: Schema.Number }));
const decodeRecord = Schema.decodeUnknownSync(Schema.Struct({ round: Schema.Number, failed: Schema.Array(Schema.String), open: Schema.Array(Schema.String), items: Schema.Array(Schema.Unknown) }));

const at = (round: number, branch: string, unverified = false) => ({ round, branch, unverified });
const AREAS = { areas: [{ area: "north" }, { area: "south" }] };

describe("a map loop with a latest record", () => {
  it("keeps the newest entry per key with its history, applies the mention and unverified rules, marks unfinished keys, and hands the final record to the phases after the repeat once", async () => {
    const { vm, seen, result } = await run(mapLoopWith("sweep.kept", "deepen.items", 4), scenario, AREAS);
    // The failed agents of F and G fail the run once nothing more can run,
    // so a Resume can run them again; every later phase ran first.
    expect(result.kind).toBe("failed");
    const records = vm.events().filter(({ type, payload }) => type === "group.settled" && decodeReducer(payload.reducer).id === "latest").map(({ payload }) => decodeRecord(payload.output));
    // The skipped round 4 marks no key failed.
    expect(records.map(({ round, failed, open }) => ({ round, failed, open }))).toEqual([
      { round: 1, failed: ["F"], open: [] },
      { round: 2, failed: ["G"], open: ["G"] },
      { round: 3, failed: [], open: ["G"] },
      { round: 4, failed: [], open: ["G"] },
    ]);
    expect(records.at(-1)?.items).toEqual([
      { ...e("A", "explained", "A@sweep"), ...at(0, "north"), unanswered: false, history: [] },
      { ...e("B", "explained", "B@r1"), ...at(1, "B"), unanswered: false, history: [{ ...e("B", "unclear", "B@sweep"), ...at(0, "north") }] },
      { ...e("C", "explained", "C@r2"), ...at(2, "C"), unanswered: false, history: [{ ...e("C", "unclear", "C@r1"), ...at(1, "B") }] },
      // The verified round 1 answer outlived the unverified one of round 2,
      // and history stays in round order when round 3 replaces it.
      { ...e("D", "explained", "D@r3"), ...at(3, "D"), unanswered: false, history: [
        { ...e("D", "unclear", "D@sweep"), ...at(0, "south", true) },
        { ...e("D", "unclear", "D@r1"), ...at(1, "D") },
        { ...e("D", "explained", "D@r2 unproven"), ...at(2, "D", true) },
      ] },
      { ...e("E", "unclear", "E@sweep"), ...at(0, "south", true), unanswered: false, history: [] },
      // B's mention adds F, whose own agent did not finish.
      { ...e("F", "unclear", "F@r1 by B"), ...at(1, "B"), unanswered: true, history: [] },
    ]);

    // The report reads the final record once, and the test runs once for
    // each mapped item.
    const report = [...seen.entries()].find(([id]) => id.startsWith("map-loop:node:3"))?.[1];
    expect(JSON.stringify(report).match(/"round":4,"failed"/g)).toHaveLength(1);
    const cold = vm.freshViews().control;
    expect(cold).toEqual(replayWorkflowControl(vm.events()));
    expect(cold.graph.nodes.filter(({ kind, ownership }) => kind === "item" && ownership._tag === "list" && ownership.parentNodeId === "map-loop:node:4").map((node) => node.kind === "item" ? node.key : "")).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  // A Resume that runs a failed sweep agent again changes the seed, so the
  // repeat that the seed starts runs again, and so do its readers. The
  // sweep writes durably, so no plan reads it as its prior handoff, and only
  // the seed links the sweep to the repeat.
  it("runs the repeat again when a Resume changes its seed", async () => {
    const durableSweep = { ...sweepPhase, join: { ...sweepPhase.join, write: { id: "map", lifetime: "durable", supersedes: [] } } };
    const document = { ...mapLoop, phases: [durableSweep, ...mapLoop.phases.slice(1)] };
    const plan = (round: number) => round === 1 ? ["B"] : [];
    const script = (southFails: boolean): Script => (definitionId, key, round) => {
      if (definitionId === "sweep" && key === "south" && southFails) return "fail";
      if (definitionId === "plan") return { handoff: { targets: plan(round).map((item) => ({ item })) } };
      return scenario(definitionId, key, round);
    };
    const { vm, result } = await run(document, script(true), AREAS);
    expect(result.kind).toBe("failed");
    expect((await drive(vm, "operator_resume", script(false))).result.kind).toBe("completed");
    const records = vm.events().filter(({ type, payload }) => type === "group.settled" && decodeReducer(payload.reducer).id === "latest").map(({ payload }) => decodeRecord(payload.output));
    expect(records.at(-1)?.items.map((item) => Schema.decodeUnknownSync(Schema.Struct({ item: Schema.String }))(item).item)).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  // A round whose `if` skips deepen settles no record, so a later round
  // folds from the last round that settled, never from the seed again.
  it("keeps earlier rounds' entries when a round skips the latest phase", async () => {
    const gated: WorkflowDocument = {
      ...mapLoop,
      phases: [
        sweepPhase,
        { repeat: { while: "plan.targets", max: 3 }, phases: [
          { ...planPhase, output: { ...planPhase.output, fields: { ...planPhase.output.fields, go: { type: "list", max: 1, of: { type: "string" } } } } },
          { ...deepenPhase("sweep.kept"), if: "plan.go" },
        ] },
        reportPhase,
      ],
    };
    const { vm, seen, result } = await run(gated, (definitionId, key, round) => {
      if (definitionId === "plan") return { handoff: { targets: [{ item: ["B", "D", "E"][round - 1] }], go: round === 2 ? [] : ["y"] } };
      if (definitionId === "sweep") return { handoff: { entries: SWEEP.get(key ?? "") ?? [] } };
      return scenario(definitionId, key, round);
    }, AREAS);
    expect(result.kind).toBe("completed");
    const records = vm.events().filter(({ type, payload }) => type === "group.settled" && decodeReducer(payload.reducer).id === "latest").map(({ payload }) => decodeRecord(payload.output));
    expect(records.map(({ round }) => round)).toEqual([1, 3]);
    const final = records.at(-1)?.items.find((item) => Schema.decodeUnknownSync(Schema.Struct({ item: Schema.String }))(item).item === "B");
    expect(final).toMatchObject({ evidence: "B@r1", round: 1 });
    const report = [...seen.entries()].find(([id]) => id.startsWith("map-loop:node:3"))?.[1];
    expect(JSON.stringify(report)).toContain("B@r1");
  });

  // ARCH-SUBSTRATE-017: each round folds once, from the round before alone.
  // Replaying the run settles every round in order, and a later read of the
  // record folds nothing again.
  it("folds each round once, never every earlier round again", async () => {
    const { vm } = await run(mapLoop, scenario, AREAS);
    const events = vm.events();
    const latest = requireReducer("latest", 1);
    const reduce = spyOn(latest, "reduce");
    try {
      const control = replayWorkflowControl(events);
      expect(reduce.mock.calls.map(([, input]) => [input.round, input.earlierRounds.map(({ round }) => round)])).toEqual([[1, []], [2, [1]], [3, [2]]]);
      nodeOutput(control, nodeById(control, "map-loop:node:2")!);
      nodeOutput(control, nodeById(control, "map-loop:node:2")!);
      expect(reduce.mock.calls).toHaveLength(3);
    } finally {
      reduce.mockRestore();
    }
  });
});

describe("a map loop that tests inside the loop", () => {
  // The plan of each round reads the record and the tests of the round
  // before, and the report after the repeat reads the last record once.
  it("gives the plan the round before's record and tests, and the report one record", async () => {
    const inLoop: WorkflowDocument = {
      ...mapLoop,
      guardrails: { max_attempts: 200 },
      phases: [
        sweepPhase,
        { repeat: { while: "plan.targets", max: 3 }, phases: [{ ...planPhase, reads: ["deepen", "test"] }, deepenPhase("sweep.kept"), testPhase("deepen.items")] },
        { ...reportPhase, reads: ["deepen"] },
      ],
    };
    const { seen, result } = await run(inLoop, (definitionId, key, round) => {
      if (definitionId === "plan") return { handoff: { targets: (round === 1 ? ["B"] : []).map((item) => ({ item })) } };
      return scenario(definitionId, key, round);
    }, AREAS);
    expect(result.kind).toBe("completed");
    const reads = (prefix: string) => [...seen.entries()].find(([id]) => id.startsWith(prefix))?.[1].reads ?? [];
    expect(reads("map-loop:node:2:round:1:node:1")).toEqual([]);
    const plan = reads("map-loop:node:2:round:2:node:1");
    expect(plan.map(({ id }) => id)).toEqual(["deepen", "test"]);
    expect(plan[0]?.entry.handoff).toMatchObject({ round: 1, failed: [] });
    expect(JSON.stringify(plan[1]?.entry.handoff)).toContain("tested B");
    const report = reads("map-loop:node:3");
    expect(report.map(({ id }) => id)).toEqual(["deepen"]);
    expect(report[0]?.entry.handoff).toMatchObject({ round: 2 });
  });
});

/** Compile a workflow as its launch would. */
function compile(document: WorkflowDocument) {
  const workflow = loadedWorkflow(document);
  return compileWorkflowControl(workflow, resolveWorkflowAgents(workflow), { skills: mapSkills }, launchGuardrailLimits(workflow, 50), { areas: [{ area: "north" }] });
}

describe("a reader outside a repeat", () => {
  // PI-AGENT-143: a list joined across rounds repeats a key that two rounds
  // report, so an item that the reader runs on would have no identity.
  it("refuses to run over a keyed list that every round adds to, naming latest", () => {
    expect(() => compile(mapLoopWith("sweep.kept", "plan.targets"))).toThrow('Phase "test" over reads "plan.targets" from outside its repeat, which joins the list of every round, so a key that two rounds report repeats; join the phase with latest');
  });

  it("sizes the record for the seed and every round, and reads it whole without a rounds multiple", () => {
    const control = compile(mapLoop);
    const deepen = control.graph.nodes.find(({ id }) => id === "map-loop:node:2:round:1:node:2");
    expect(deepen).toMatchObject({ reducer: { id: "latest", seed: { nodeId: "map-loop:node:1", field: "kept" } } });
    // The seed keeps at most 2 areas x 3 entries; each of 3 rounds adds at
    // most 3 targets x 3 entries.
    expect(deepen?.kind === "list" ? deepen.reducer.contract["items"]?.max : undefined).toBe(2 * 3 + 3 * 3 * 3);
    const test = control.graph.nodes.find(({ id }) => id === "map-loop:node:4");
    expect(test?.kind === "list" ? test.width : undefined).toBe(2 * 3 + 3 * 3 * 3);
  });

  // A delivered sweep handoff with too many entries is cut to the list's
  // max before the seed folds, as a list that a phase runs over is.
  it("counts a seed that one agent wrote as a structural list of that agent", () => {
    const { over: _over, label: _label, join: _join, ...sweep } = sweepPhase;
    const seeded = mapLoopWith("sweep.entries", "deepen.items");
    const single = loadedWorkflow({ ...seeded, phases: [sweep, ...seeded.phases.slice(1)] });
    expect(resolveWorkflowAgents(single).get("sweep")?.countedLists).toEqual(["entries"]);
  });

  // One round joins each key once, so a reader over it needs no latest.
  it("lets a reader outside a repeat of one round run over its list", () => {
    const once = mapLoopWith("sweep.kept", "plan.targets", 1);
    expect(compile(once).graph.nodes.find(({ id }) => id === "map-loop:node:4")).toMatchObject({ kind: "list", width: 3 });
  });

  it("refuses a repeat over a keyed list that every round of another repeat adds to", () => {
    const each = { repeat: { each: "plan.targets" }, phases: [{ phase: "check", brief: "Check.", output: { summary: "The check." } }] };
    expect(() => compile({ ...mapLoop, phases: [...mapLoop.phases.slice(0, 2), each] })).toThrow('reads "plan.targets" from outside its repeat, which joins the list of every round, so a key that two rounds report repeats; join the phase with latest');
  });

  it.each([
    // The sweep allows a status that the deepen entries do not.
    ["a seed whose item field allows a value that the record refuses", "sweep.kept", 'does not fit reducer "latest@1": seed "sweep.kept" allows "unknown" for "status", which the record does not', { status: { type: "enum", values: ["explained", "unclear", "unknown"] } }],
    ["a seed whose item field the record does not declare", "sweep.kept", 'does not fit reducer "latest@1": seed "sweep.kept" declares "note", which the record does not', { note: { type: "string" } }],
    ["a seed inside the repeat", "plan.targets", 'seed "plan.targets" must name a phase outside every repeat that runs before this one', undefined],
    ["a seed that is not a list of objects", "sweep.failed", /seed "sweep\.failed" must name a list field of object items$/, undefined],
  ])("refuses %s", (_name, seed, message, sweepFields) => {
    const document = mapLoopWith(seed, "deepen.items");
    const sweep = { ...sweepPhase, output: { summary: "The map.", fields: { entries: { ...entryList, of: { ...entryList.of, fields: { ...entryList.of.fields, ...sweepFields } } } } } };
    expect(() => compile(sweepFields === undefined ? document : { ...document, phases: [sweep, ...document.phases.slice(1)] })).toThrow(message);
  });
});

describe("launch verification of a latest record", () => {
  // The verifier folds synthetic reports that hold each quote as acceptance
  // stores it, also a quote whose authored example is text.
  it("accepts a record whose entries quote evidence with an authored example", () => {
    const quoted = { ...entryList, of: { type: "object", fields: { ...entryList.of.fields, evidence: { type: "quote", example: "export const limit = 1024;" } } } };
    const document: WorkflowDocument = {
      id: "quoted",
      name: "Quoted",
      phases: [
        { repeat: { while: "plan.targets", max: 2 }, phases: [planPhase, { ...deepenPhase("unused"), output: { summary: "The answer.", fields: { entries: quoted } }, join: { reducer: "latest", with: { items: "entries", by: "item" } } }] },
        testPhase("deepen.items"),
      ],
    };
    const workflow = loadedWorkflow(document);
    expect(verifyAuthoredWorkflow(workflow, resolveWorkflowAgents(workflow), { skills: mapSkills }).result).not.toBe("invalid");
  });
});

