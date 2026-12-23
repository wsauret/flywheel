import { describe, expect, test } from "bun:test";
import { accumulatorStateFromProjection, contextFromProjection, createWorkflowContextProjection } from "../../../../src/workflows/context-bundle/context-projection.js";
import { buildContextAccumulatedFact, buildContextInputAddedFact, buildContextInputSeededFact, type WorkflowContextFact } from "../../../../src/workflows/context-bundle/context-facts.js";
import { makeEntry } from "./_context-accumulator-fixtures.js";
import { inMemoryEventReader } from "../../../helpers/in-memory-event-reader.js";
import { initializedWorkflowRoot, recoveredWorkflowRoot, storedWorkflowFacts } from "../../../helpers/workflow-root-fixtures.js";
import { InvariantViolation } from "../../../../src/infra/guards/invariant.js";
import { asAsyncEventReadSurface, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js";

/** The context of `events` as a cold read of the held projection finds it. */
async function storedContext(events: readonly StoredFact[]) {
  return accumulatorStateFromProjection(await createWorkflowContextProjection(asAsyncEventReadSurface(inMemoryEventReader([...events])), "session").replay());
}

function persistedContextFacts(): WorkflowContextFact[] {
  return [
    buildContextInputSeededFact("wf", "verbatim request"),
    buildContextAccumulatedFact(makeEntry({
      entryId: "plan",
      agentName: "Plan",
      writes: [{ id: "plan", lifetime: "durable", supersedes: [] }],
      handoff: { version: 1 },
      timestamp: 2,
    })),
    buildContextAccumulatedFact(makeEntry({
      entryId: "review",
      agentName: "Review",
      writes: [{ id: "reviewed-plan", lifetime: "durable", supersedes: ["plan"] }],
      handoff: { version: 2 },
      timestamp: 3,
    })),
  ];
}

describe("context accumulator persistence", () => {
  test("retains the ordinary launch seed before initialized control", async () => {
    const initialized = {
      ...initializedWorkflowRoot,
      payload: { control: { ...initializedWorkflowRoot.payload.control, aggregateSeq: 2 } },
    };
    const events = storedWorkflowFacts([buildContextInputSeededFact("wf", "original"), initialized]);
    const sourceBytes = JSON.stringify(events);
    const projection = createWorkflowContextProjection(asAsyncEventReadSurface(inMemoryEventReader(events)), "session");
    expect(contextFromProjection(await projection.replay()).request?.original).toBe("original");
    expect((await storedContext(events))?.artifacts["user-request"]?.value).toBe("original");
    expect(JSON.stringify(events)).toBe(sourceBytes);
  });

  test.each(["cold", "replay", "apply"] as const)("recovered context drops superseded artifacts before parsing poison on %s", async (mode) => {
    const events = storedWorkflowFacts([initializedWorkflowRoot, ...persistedContextFacts()]);
    const reader = inMemoryEventReader(events);
    const projectionReader = asAsyncEventReadSurface(reader);
    const held = mode === "cold" ? null : createWorkflowContextProjection(projectionReader, "session");
    const snapshot = held ? accumulatorStateFromProjection(await held.replay()) : null;
    events.push({ ...storedWorkflowFacts([buildContextInputSeededFact("wf", "poison")], 4)[0]!, payload: {} }, ...storedWorkflowFacts([
      recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 7),
      buildContextInputSeededFact("wf", "recovered request"),
    ], 5));
    const projection = held ?? createWorkflowContextProjection(projectionReader, "session");
    if (mode === "apply") await projection.apply(events.slice(4));
    const state = mode === "apply" ? projection.getState() : await projection.replay();
    expect(contextFromProjection(state)).toMatchObject({ request: { original: "recovered request" }, artifacts: [] });
    expect(projection.getPosition()).toBe(70);
    expect(createWorkflowContextProjection(projectionReader, "session")).toBe(projection);
    expect(await storedContext(events)).toEqual(accumulatorStateFromProjection(state));
    if (snapshot) expect(snapshot.entries).toHaveLength(2);
    const second = storedWorkflowFacts([
      recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 9),
      buildContextInputSeededFact("wf", "latest request"),
    ], 7);
    events.push(...second);
    if (mode === "apply") await projection.apply(second);
    expect(contextFromProjection(await projection.replay())).toMatchObject({ request: { original: "latest request" }, artifacts: [] });
    expect(Object.keys((await storedContext(events))?.artifacts ?? {})).toEqual(["user-request"]);
    expect(events[4]?.payload).toEqual({});
  });

  test("folds request addenda in order beside the prior handoff, and refuses a repeated key", async () => {
    const readBy = { attemptId: "plan-1", agentName: "Plan", conversationId: "conversation-1" };
    const first = buildContextInputAddedFact({ key: "msg:parent:tool-1", source: { kind: "parent", name: "Chat" }, text: "Use SQLite.", readBy });
    const second = buildContextInputAddedFact({
      key: "msg:parent:tool-2", source: { kind: "parent", name: "Chat" }, text: "Skip the CLI.",
      personWords: "no cli please", attachmentCount: 2, readBy,
    });
    const events = storedWorkflowFacts([
      initializedWorkflowRoot,
      buildContextInputSeededFact("wf", "verbatim request"),
      buildContextAccumulatedFact(makeEntry({ entryId: "plan-1", agentName: "Plan", writes: [{ id: "plan", lifetime: "transient" }], handoff: { summary: "raw plan" }, timestamp: 2 })),
      first,
      second,
    ]);
    const projection = createWorkflowContextProjection(asAsyncEventReadSurface(inMemoryEventReader(events)), "session");
    const context = contextFromProjection(await projection.replay());
    expect(context.request).toEqual({ original: "verbatim request", addenda: [first.payload, second.payload] });
    expect(context.priorHandoff?.entryId).toBe("plan-1");
    expect((await storedContext(events))?.addenda).toEqual([first.payload, second.payload]);

    events.push(...storedWorkflowFacts([first], events.length));
    await expect(projection.replay()).rejects.toMatchObject({ _tag: "InvariantViolation", kind: "duplicate-event", eventPosition: events.length * 10 });
  });

  test.each([14, 99])("a malformed recovered root version %s fences every context read", async (version) => {
    const events = storedWorkflowFacts([initializedWorkflowRoot, ...persistedContextFacts()]);
    const reader = inMemoryEventReader(events);
    const projection = createWorkflowContextProjection(asAsyncEventReadSurface(reader), "session");
    // A recovery commits its root with the context seed it starts from in one batch.
    const [recovered, seed] = storedWorkflowFacts([recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 6), buildContextInputSeededFact("wf", "recovered request")], 4);
    const root = { ...recovered!, version, payload: {} };
    events.push(root, seed!);
    await expect(projection.replay()).rejects.toThrow(InvariantViolation);
    await expect(projection.apply([root, seed!])).rejects.toThrow(InvariantViolation);
    await expect(createWorkflowContextProjection(asAsyncEventReadSurface(inMemoryEventReader(events)), "session").replay()).rejects.toThrow(InvariantViolation);
    
  });
});
