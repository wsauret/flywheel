import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { migrateCompletions, migrateRunRecords } from "../../../../../src/orchestration/modules/subagents/migrations/run-records.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { InvariantViolation } from "../../../../../src/infra/guards/invariant.js"
import { makeLifecycle } from "../../chat/lifecycle/_chat-runner-lifecycle-fixtures.js"
import { parseSubagentRunFact, type SubagentRunFact } from "../../../../../src/orchestration/modules/subagents/facts.js"
import { buildDurableSubagentCreated, buildSubagentCanceled, buildSubagentCompleted, buildSubagentPaused, buildSubagentResumed } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { loadSubagentRunsFromEvents } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import { createSubagentToolSummaryReader } from "../../../../../src/orchestration/modules/subagents/history/tool-summary.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"

const CHILD = "child-1"
const PARENT = "parent-1"

function created(selection: { model?: string } = { model: "test-model" }): SubagentRunFact {
  return buildDurableSubagentCreated({
    childSessionId: CHILD,
    childRunId: "run-1",
    conversationId: "child-conversation",
    parentSessionId: PARENT,
    parentConversationId: "parent-conversation",
    parentToolCallId: "tool-1",
    persona: { name: "explorer", kind: "persona" },
    capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
    admittedModuleIds: [],
    skillsRevision: 1,
    ...selection,
    tools: ["read"],
    executionCwd: "/work/app",
    budget: { maxTurns: 10, maxTokens: 0 },
    parentDepth: 0,
    description: "Fixture child",
  })
}

/** Facts stored on the child aggregate, in order, with the timestamps a fold reads. */
function stored(facts: readonly SubagentRunFact[], sessionId = CHILD): StoredFact[] {
  return facts.map((fact, index) => ({
    ...fact,
    id: `e-${index + 1}`,
    position: index + 1,
    seq: index,
    aggregateId: `session:${sessionId}`,
    sessionId,
    timestamp: 1000 + index,
  }))
}

describe("child_run.created", () => {
  const temporary = temporaryDirectories()

  test("opening a mixed history updates only former cloud module IDs and preserves the launch binding", () => {
    const dbFile = join(temporary("child-modules-"), "events.sqlite")
    const store = createSqliteEventStore(dbFile)
    try {
      const start = created()
      if (start.type !== "child_run.created") throw new Error("expected a child launch")
      const ids = ["workflows", "cloud-machines", "code-mode"]
      const identity = JSON.stringify({ moduleIds: ids })
      const grant = { ...start.payload.capabilityGrant, required: ["cloud-machines"], capabilities: ids, moduleIds: ids, identity }
      const legacy = { ...start.payload, capabilityGrant: grant, admittedModuleIds: ids }
      const current = { ...start.payload, childRunId: "run-2", description: "cloud-machines" }
      const [first, second] = stored([start, start])
      store.appendBatch([{ ...first!, payload: legacy }, { ...second!, payload: current }])
      expect(migrateRunRecords(dbFile)).toEqual({ repaired: 1 })
      const rows = store.read({ sessionId: CHILD })
      const expected = ["workflows", "cloud-agents", "code-mode"]
      expect(loadSubagentRunsFromEvents(rows)).toMatchObject([
        { childRunId: "run-1", capabilityGrant: { ...grant, required: ["cloud-agents"], capabilities: expected, moduleIds: expected }, admittedModuleIds: expected },
        { childRunId: "run-2", description: "cloud-machines" },
      ])
      expect(rows[1]?.payload).toEqual(current)
      expect(migrateRunRecords(dbFile)).toEqual({ repaired: 0 })
      expect(store.read({ sessionId: CHILD })).toEqual(rows)
    } finally { store.close() }
  })

  test("an unknown module leaves the whole launch intact and stops recovery without a provider failure", async () => {
    const dbFile = join(temporary("unknown-module-"), "events.sqlite")
    const store = createSqliteEventStore(dbFile)
    try {
      const [run] = stored([created()])
      store.appendBatch([{ ...run!, payload: { ...run!.payload, admittedModuleIds: ["cloud-machines", "unknown-module"] } }])
      const before = store.read({ sessionId: CHILD })
      expect(migrateRunRecords(dbFile)).toEqual({ repaired: 0 })
      const rows = store.read({ sessionId: CHILD })
      expect(rows).toEqual(before)
      const { lifecycle, state, failures } = makeLifecycle(undefined, deps => {
        deps.createAgent = () => {
          loadSubagentRunsFromEvents(rows)
          throw new Error("unexpected child admission")
        }
      })
      try {
        lifecycle.requestWithContext("resume", "context")
        await lifecycle.settle()
        expect(failures).toEqual([expect.stringContaining(`local history at record ${rows[0]!.position}`)])
      } finally {
        state.end()
        await lifecycle.terminateBackgroundWorks()
      }
    } finally { store.close() }
  })

  test("a damaged run cannot acquire a Resume budget from a later format", () => {
    const dbFile = join(temporary("invalid-run-"), "events.sqlite")
    const store = createSqliteEventStore(dbFile)
    try {
      const [resume] = stored([
        buildSubagentResumed({ childRunId: "run-1", authorizationId: "a", continuation: 1, maxTurns: 99 }),
      ])
      store.appendBatch([{ ...resume!, version: 1 }])
      const before = store.read({ sessionId: CHILD })
      migrateRunRecords(dbFile)
      expect(store.read({ sessionId: CHILD })).toEqual(before)
    } finally { store.close() }
  })

  test("a completion that recorded no publications gains an empty list", () => {
    const dbFile = join(temporary("completion-upgrade-"), "events.sqlite")
    const store = createSqliteEventStore(dbFile)
    try {
      const [completion] = stored([buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "done", durationMs: 1 })])
      const { publications: _publications, ...payload } = completion!.payload
      store.appendBatch([{ ...completion!, version: 5, payload }])
      expect(migrateCompletions(dbFile)).toEqual({ repaired: 1 })
      expect(store.read({ sessionId: CHILD })[0]).toMatchObject({ version: 6, payload: { ...payload, publications: [] } })
    } finally { store.close() }
  })

  test("a run of version 3 becomes the current version with its recorded payload", () => {
    const dbFile = join(temporary("child-upgrade-"), "events.sqlite")
    const store = createSqliteEventStore(dbFile)
    try {
      const [run] = stored([created()])
      store.appendBatch([{ ...run!, version: 3 }])
      expect(migrateRunRecords(dbFile)).toEqual({ repaired: 1 })
      expect(store.read({ sessionId: CHILD })[0]).toMatchObject({ version: 4, payload: run!.payload })
    } finally { store.close() }
  })
})

describe("subagent.paused", () => {
  test("round-trips through the fact schema with who paused it", () => {
    const fact = buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" })
    expect(parseSubagentRunFact(fact)).toEqual({ type: "subagent.paused", version: 1, actor: "flywheel", payload: { childRunId: "run-1", pausedBy: "person" } })
    expect(() => parseSubagentRunFact({ ...fact, payload: { childRunId: "run-1", pausedBy: "nobody" } })).toThrow()
  })

  test.each([true, false])("a created run keeps its binding across pause and resume, with or without a model preview: %s", (selected) => {
    const start = selected ? created() : created({})
    const paused = loadSubagentRunsFromEvents(stored([start, buildSubagentPaused({ childRunId: "run-1", pausedBy: "runtime" })]))
    expect(paused).toHaveLength(1)
    expect(paused[0]).toMatchObject({ status: "paused", pausedBy: "runtime", pausedAt: 1001, pauseEventId: "e-2", toolUseId: "tool-1" })
    expect(paused[0]?.model).toBe(selected ? "test-model" : undefined)

    const resumed = loadSubagentRunsFromEvents(stored([
      start,
      buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" }),
      buildSubagentResumed({ childRunId: "run-1", authorizationId: "explicit:tool-1", continuation: 1 }),
    ]))
    expect(resumed[0]).toMatchObject({ status: "created", continuationCount: 1 })
    expect(resumed[0]?.model).toBe(selected ? "test-model" : undefined)
    expect(resumed[0]?.pausedBy).toBeUndefined()
    expect(resumed[0]?.pausedAt).toBeUndefined()
  })

  test("only a running run can be paused", () => {
    const twice = stored([
      created(),
      buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" }),
      buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" }),
    ])
    expect(() => loadSubagentRunsFromEvents(twice)).toThrow(InvariantViolation)
  })

  test("the parent's card summary says who paused the child and reads a created run as active", async () => {
    const linked: StoredFact = {
      id: "p-1", position: 1, seq: 0, aggregateId: `session:${PARENT}`, sessionId: PARENT, timestamp: 999, actor: "flywheel",
      type: "session.child.linked", version: 1,
      payload: { childSessionId: CHILD, lastUpdated: "2026-09-21T00:00:00.000Z" },
    }
    const runFacts = stored([created(), buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" })]).map((fact) => ({ ...fact, position: fact.position + 1 }))
    const paused = (await createSubagentToolSummaryReader(asAsyncEventReadSurface(inMemoryEventReader([linked, ...runFacts])), PARENT).replay()).summaries.get("tool-1")
    expect(paused).toMatchObject({ status: "paused", pausedBy: "person", ownsSettlement: true, linkUri: `flywheel://session/${CHILD}` })

    // A created run is owned by a live child: a crash converts it to interrupted
    // and a shutdown to paused before any fold reads it, so a client that attaches
    // while the child runs sees the same active card as the client that was there.
    const running = (await createSubagentToolSummaryReader(asAsyncEventReadSurface(inMemoryEventReader([linked, ...runFacts.slice(0, 1)])), PARENT).replay()).summaries.get("tool-1")
    expect(running).toMatchObject({ status: "active" })
  })

  test("an exit cut in the child's own conversation keeps the parent's card active", async () => {
    const linked: StoredFact = {
      id: "p-1", position: 1, seq: 0, aggregateId: `session:${PARENT}`, sessionId: PARENT, timestamp: 999, actor: "flywheel",
      type: "session.child.linked", version: 1,
      payload: { childSessionId: CHILD, lastUpdated: "2026-09-21T00:00:00.000Z" },
    }
    const [createdFact, pausedFact] = stored([created(), buildSubagentPaused({ childRunId: "run-1", pausedBy: "runtime" })])
    const timestamp = "2026-09-25T00:00:00.000Z"
    const exitTurnEnd: StoredFact = {
      id: "c-1", position: 3, seq: 0, aggregateId: "conversation:child-conversation", sessionId: CHILD, timestamp: 1001, actor: "flywheel",
      type: "chat.entries.appended", version: 3,
      payload: { conversationId: "child-conversation", entries: [
        { kind: "message", id: "u-1", parentId: null, timestamp, message: { kind: "user", content: "investigate" } },
        { kind: "message", id: turnEndEntryId(interruptedTurnEnd("exit"), "k"), parentId: "u-1", timestamp, message: { kind: "user", content: interruptedTurnMessage("exit", true), origin: "system" } },
      ] },
    }
    const facts: StoredFact[] = [linked, { ...createdFact!, position: 2 }, exitTurnEnd, { ...pausedFact!, position: 4 }]
    const reader = createSubagentToolSummaryReader(asAsyncEventReadSurface(inMemoryEventReader(facts)), PARENT)
    const summary = (await reader.replay()).summaries.get("tool-1")
    expect(summary).toMatchObject({ status: "active" })

    // A person's interrupt of the waiting child records their turn end over
    // the cut, and the card says the person interrupted it.
    const personTurnEnd: StoredFact = {
      id: "c-2", position: 5, seq: 1, aggregateId: "conversation:child-conversation", sessionId: CHILD, timestamp: 1002, actor: "flywheel",
      type: "chat.entries.appended", version: 3,
      payload: { conversationId: "child-conversation", entries: [
        { kind: "message", id: turnEndEntryId(interruptedTurnEnd("person"), "k2"), parentId: turnEndEntryId(interruptedTurnEnd("exit"), "k"), timestamp, message: { kind: "user", content: interruptedTurnMessage("person", false), origin: "system" } },
      ] },
    }
    facts.push(personTurnEnd)
    const interrupted = (await reader.replay()).summaries.get("tool-1")
    expect(interrupted).toMatchObject({ status: "paused", pausedBy: "person" })
  })
})

describe("subagent.canceled", () => {
  test.each([
    ["running", []],
    ["completed", [buildSubagentCompleted({ childRunId: "run-1", status: "completed", isError: false, content: "done", durationMs: 1 })]],
    ["paused", [buildSubagentPaused({ childRunId: "run-1", pausedBy: "person" })]],
    ["already canceled", [buildSubagentCompleted({ childRunId: "run-1", status: "failed", isError: true, content: "failed", durationMs: 1 }), buildSubagentCanceled({ childRunId: "run-1", by: "agent" })]],
  ] as const)("only a failed or partial run takes a Cancel, not a %s one", (_state, before) => {
    expect(() => loadSubagentRunsFromEvents(stored([created(), ...before, buildSubagentCanceled({ childRunId: "run-1", by: "person" })]))).toThrow(InvariantViolation)
  })
})
