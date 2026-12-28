import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describe, expect, it } from "bun:test"
import { DebugLog, scanDebugLogFiles } from "../../../../src/infra/diagnostics/debug-log.js"
import { createEmit, EventBus } from "../../../../src/infra/substrate/events/event-bus.js"
import { asAsyncEventWriter, PersistenceWriteRefused, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createEventStoreWriterLane } from "../../../../src/infra/substrate/store/event-store-writer-lane.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import type { SessionBudgetStore } from "../../../../src/orchestration/session/runtime-facts/budget-store-types.js"
import {
  subscribeSessionRuntimeFacts,
  wireSessionSubscribers,
} from "../../../../src/orchestration/session/persistence/create-session-infra.js"
import { createSessionFactWriter, type SessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { discardingSessionFactWriter } from "../../../helpers/event-writer-doubles.js"
import type { SessionRuntimeFact } from "../../../../src/orchestration/session/runtime-facts/session-runtime-event-types.js"
import type { SessionToolExecutionStore } from "../../../../src/orchestration/session/runtime-facts/tool-execution-types.js"
import { presentationChannel } from "../../../../src/infra/substrate/events/error-presentation.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

function fakeWriter(record: (fact: SessionRuntimeFact) => Promise<StoredFact | null>): SessionFactWriter {
  return discardingSessionFactWriter({
    record,
    flush: async () => ({ kind: "drained", acked: [] }),
    drain: async () => { throw new Error("mid-session durability must not close the writer lane") },
  })
}

function stored(fact: SessionRuntimeFact, position: number): StoredFact {
  return {
    aggregateId: "session:s1",
    sessionId: "s1",
    id: `event-${position}`,
    position,
    seq: position - 1,
    timestamp: position,
    type: fact.type,
    version: fact.version,
    actor: fact.actor,
    payload: fact.payload,
  }
}

function budgetStore(applied: StoredFact[]): SessionBudgetStore {
  return {
    applyStoredFact: async (event) => { applied.push(event) },
    recordInvocation: async () => {},
    getInvocationsUsed: async () => 0,
    getTokensUsed: async () => 0,
    metrics: async () => ({ tokens: 0, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 0, contextPromptTokens: 0 }),
    getContextUtilization: async () => ({ promptTokens: 0, contextWindow: 0, percent: 0 }),
    dispose() {},
    recordProcessStarted: async () => {},
  }
}

function toolStore(applied: StoredFact[]): SessionToolExecutionStore {
  return { applyStoredFact: async (event) => { applied.push(event) }, loadTimeline: async () => [], dispose() {} }
}

describe("session runtime fact subscription", () => {
  const temporaryDirectory = temporaryDirectories()

  it("waits for ordered tool input and result delivery without republishing budget facts", async () => {
    const bus = new EventBus()
    const budgetApplied: StoredFact[] = []
    const toolApplied: StoredFact[] = []
    const facts: SessionRuntimeFact[] = []
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const wiring = wireSessionSubscribers(bus, {
      budgetStore: budgetStore(budgetApplied),
      sessionEventWriter: fakeWriter(async (fact) => {
        const position = facts.push(fact)
        started.resolve()
        await release.promise
        return stored(fact, position)
      }),
      toolExecutionStore: toolStore(toolApplied),
    }, "s1")
    const emit = createEmit(bus)

    emit("tool.input.completed", {
      sessionId: "s1",
      data: {
        type: "tool.input.completed",
        model_request_id: "request-1",
        tool_use: {
          id: "tool-1",
          name: "read",
          provider_call_id: "call-1",
          provider_tool_name: "read",
          executable_tool_name: "read",
          input: { path: "src/example.ts" },
          execution: { mode: "foreground", trace_kind: "tool" },
        },
      },
    })
    emit("tool.result.recorded", {
      sessionId: "s1",
      data: {
        type: "tool.result.recorded",
        tool_use_id: "tool-1",
        content: [{ type: "text", text: "ok" }],
        is_error: false,
      },
    })

    const barrier = wiring.awaitDurableFacts()
    await started.promise
    expect(toolApplied).toEqual([])
    release.resolve()
    await barrier
    expect(facts.map((fact) => fact.type)).toEqual(["tool.input.completed", "tool.result.recorded"])
    expect(toolApplied.map(({ type }) => type)).toEqual(["tool.input.completed", "tool.result.recorded"])
    expect(budgetApplied).toEqual([])

    for (const unsub of wiring.unsubscribes) unsub()
    await bus.dispose()
  })

  it("raises a transient toast for a dropped write and resolves it on recovery", async () => {
    const bus = new EventBus()
    const operations: Array<{ type: string; id?: string; message?: string; channel?: string }> = []
    bus.subscribeToType("agent.notice.changed", (event) => {
      const operation = event.data.operation
      operations.push(operation.type === "upsert"
        ? { type: operation.type, id: operation.notice.id, message: operation.notice.message, channel: presentationChannel(operation.notice.presentation) }
        : operation.type === "resolve"
          ? { type: operation.type, id: operation.id }
          : { type: operation.type })
    }, { deliveryClass: "ui", label: "runtime-fact-recovery-test" })
    let fail = true
    let position = 0
    const writer = fakeWriter(async (fact) => {
      if (fail) throw new Error("database is locked")
      position += 1
      return stored(fact, position)
    })
    const subscription = subscribeSessionRuntimeFacts(bus, { sessionEventWriter: writer })
    const emit = createEmit(bus)

    emit("agent.error.observed", {
      sessionId: "s1",
      data: { message: "lost" },
    })
    await bus.drain()
    fail = false
    emit("agent.error.observed", {
      sessionId: "s1",
      data: { message: "recovered" },
    })
    await bus.drain()
    // No barrier waited on the drop, so the next barrier reports it once;
    // after that report, recovered persistence admits later barriers.
    await expect(subscription.awaitDurableFacts()).rejects.toThrow("database is locked")
    await expect(subscription.awaitDurableFacts()).resolves.toBeUndefined()
    // A drop after recovery starts a fresh streak with a fresh count.
    fail = true
    emit("agent.error.observed", {
      sessionId: "s1",
      data: { message: "lost again" },
    })
    await bus.drain()

    expect(operations).toEqual([
      { type: "upsert", channel: "toast", id: "runtime-fact-persistence-drop", message: "1 runtime fact was dropped after persistence retries: database is locked" },
      { type: "resolve", id: "runtime-fact-persistence-drop" },
      { type: "upsert", channel: "toast", id: "runtime-fact-persistence-drop", message: "1 runtime fact was dropped after persistence retries: database is locked" },
    ])
    // The accessor still reports the first drop for headless evidence checks.
    expect(subscription.getPersistenceFailure()?.message).toBe("database is locked")
    subscription.unsubscribe()
    await bus.dispose()
  })

  it("reports a failed write to the waiting barrier once despite a later successful write", async () => {
    const bus = new EventBus()
    const failure = new Error("database is locked")
    let position = 0
    const writer = fakeWriter(async (fact) => {
      if (JSON.stringify(fact.payload).includes("producer output")) throw failure
      position += 1
      return stored(fact, position)
    })
    const wiring = wireSessionSubscribers(bus, {
      budgetStore: budgetStore([]),
      sessionEventWriter: writer,
      toolExecutionStore: toolStore([]),
    }, "s1")
    const emit = createEmit(bus)
    try {
      emit("agent.error.observed", { sessionId: "s1", data: { message: "producer output" } })
      const producerBarrier = wiring.awaitDurableFacts()
      emit("agent.error.observed", { sessionId: "s1", data: { message: "concurrent display" } })

      await expect(producerBarrier).rejects.toMatchObject({ message: failure.message, cause: failure })
      expect(position).toBe(1)
      await expect(wiring.awaitDurableFacts()).resolves.toBeUndefined()
    } finally {
      for (const unsub of wiring.unsubscribes) unsub()
      await bus.dispose()
    }
  })

  it("reports a lane-backed refusal once, as itself, and admits the barrier after recovery", async () => {
    // Production writers hold a writer-lane lease, which keeps a rejected item
    // until a barrier flushes it; the barrier that reports the loss consumes it.
    const store = createSqliteEventStore(path.join(temporaryDirectory("runtime-fact-lane-"), "events.sqlite"))
    const refusal = new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 129, limitBytes: 128 })
    const lane = createEventStoreWriterLane({
      ...store,
      commitItems: async (items) => items.map((item) => JSON.stringify(item.events[0]?.payload).includes("oversized")
        ? { kind: "rejected", error: refusal }
        : store.commitItems([item])[0]!),
    })
    const writer = createSessionFactWriter({ sessionId: "s1", writer: asAsyncEventWriter(store), lane: lane.lease({ kind: "session", sessionId: "s1" }) })
    const bus = new EventBus()
    const subscription = subscribeSessionRuntimeFacts(bus, { sessionId: "s1", sessionEventWriter: writer })
    const emit = createEmit(bus)
    try {
      emit("agent.error.observed", { sessionId: "s1", data: { message: "oversized" } })
      await expect(subscription.awaitDurableFacts()).rejects.toBe(refusal)
      emit("agent.error.observed", { sessionId: "s1", data: { message: "next turn" } })
      await expect(subscription.awaitDurableFacts()).resolves.toBeUndefined()
      expect(store.read({ sessionId: "s1", types: ["agent.error.observed"] })).toHaveLength(1)
    } finally {
      subscription.unsubscribe()
      await bus.dispose()
      writer.dispose()
      await lane.dispose()
      store.close()
    }
  })

  it("reports a missing stored-event acknowledgement when the caller requires durable evidence", async () => {
    const bus = new EventBus()
    const subscription = subscribeSessionRuntimeFacts(bus, {
      sessionEventWriter: fakeWriter(async () => null),
      requireStoredFacts: true,
    })

    createEmit(bus)("agent.error.observed", {
      sessionId: "s1",
      data: { message: "not acknowledged" },
    })
    await bus.drain()

    expect(subscription.getPersistenceFailure()?.message).toContain("was not acknowledged")
    subscription.unsubscribe()
    await bus.dispose()
  })

  it("reports strict runtime-event mapping failures", async () => {
    const bus = new EventBus()
    const subscription = subscribeSessionRuntimeFacts(bus, {
      sessionEventWriter: fakeWriter(async (fact) => stored(fact, 1)),
      requireStoredFacts: true,
    })

    createEmit(bus)("tool.result.recorded", { sessionId: "s1", data: {} })
    await bus.drain()

    expect(subscription.getPersistenceFailure()?.message).toContain("tool.result.recorded event missing tool_use_id")
    subscription.unsubscribe()
    await bus.dispose()
  })

  it("keeps message content out of the debug log and the store, and routes a breadcrumb to the debug log", async () => {
    const baseDir = path.join(os.tmpdir(), `flywheel-runtime-fact-debug-${process.pid}-${crypto.randomUUID()}`)
    fs.mkdirSync(baseDir, { recursive: true })
    try {
      await DebugLog.init({ stateDir: projectStateDir(baseDir) })
      const bus = new EventBus()
      const facts: SessionRuntimeFact[] = []
      const subscription = subscribeSessionRuntimeFacts(bus, {
        sessionEventWriter: fakeWriter(async (fact) => {
          facts.push(fact)
          return stored(fact, facts.length)
        }),
      })
      const emit = createEmit(bus)

      emit("model.user_message.recorded", {
        sessionId: "s1",
        data: { message: { content: "pasted text that belongs to the conversation", origin: "user" } },
      })
      emit("model.assistant_message.recorded", {
        sessionId: "s1",
        data: { message: { content: [{ type: "text", text: "assistant text that belongs to the conversation" }] } },
      })
      emit("agent.workflow_link.published", {
        sessionId: "s1",
        data: { tool_use_id: "tool-1", link_uri: "flywheel://session/child" },
      })
      await bus.drain()

      // Nothing durable was recorded for any of the three families.
      expect(facts).toEqual([])
      expect(subscription.getPersistenceFailure()).toBeNull()
      subscription.unsubscribe()
      await bus.dispose()
      await DebugLog.close()

      const logDir = path.join(baseDir, ".flywheel", "log")
      const files = fs.readdirSync(logDir).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(logDir, name))
      const records = [...scanDebugLogFiles(files, { sessionId: "s1" })]
      expect(records.map((record) => record.type)).toEqual(["agent.workflow_link.published"])
      expect(files.map((file) => fs.readFileSync(file, "utf8")).join("")).not.toContain("belongs to the conversation")
    } finally {
      await DebugLog.close()
      fs.rmSync(baseDir, { recursive: true, force: true })
    }
  })
})
