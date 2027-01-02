import { expect, test } from "bun:test"
import type { PausedBy } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { BackgroundWorkResult } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js"
import { isWorkingStatus } from "../../../../../../src/protocol/session/status-protocol-types.js"
import { processSettled } from "../../../../../helpers/process-settled.js"
import { createStatusProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/status-projection.js"
import { entry, flush, NOTHING_OWED, sink, store } from "../../_status-projection-fixtures.js"
import { registerLiveSessionControl, savingInterrupt } from "../../../../../../src/orchestration/session/control/live-session-control.js"
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js"
import { inMemoryEventReader } from "../../../../../helpers/in-memory-event-reader.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"

test("while a session's interrupt still saves, a held store read or output flush does not delay the idle status, and the save brings its output position", async () => {
  const read = Promise.withResolvers<void>()
  const saved = Promise.withResolvers<void>()
  let saving: Promise<void> | undefined
  let busy = false
  let waitsChanged: (sessionId: string) => void = () => {}
  const whenRead = async <T>(value: T): Promise<T> => { if (busy) await read.promise; return value }
  // The session store changes an entry in place, so a held read sees the cut.
  const chat = entry({ runnerState: "streaming", streamPhase: "generating" })
  const s = store({ "chat-1": chat })
  const out = sink()
  const projection = createStatusProjection({
    ...NOTHING_OWED, sessionStore: s.store, publish: out.publish, outputPosition: out.outputPosition,
    flushOutput: () => whenRead(undefined),
    awaitsContinuation: () => whenRead(false),
    replyWaits: { addressees: () => whenRead([]), onChange: (listener) => { waitsChanged = listener; return () => {} } },
    savingInterrupt: () => saving,
  })
  const statuses = () => out.patches.flatMap(({ payload }) => payload.kind === "status.updated" ? [payload.status] : [])
  try {
    await flush()
    busy = true
    // A read that the store holds is in flight when the person interrupts.
    waitsChanged("chat-1")
    await flush()
    saving = saved.promise
    s.set("chat-1", Object.assign(chat, { runnerState: "idle" }))
    await flush()
    expect(statuses()).toMatchObject([{ activity: "idle", waitingOnBackgroundWork: false, settledOutputPosition: null }])

    saving = undefined
    saved.resolve()
    read.resolve()
    await flush()
    expect(statuses()).toMatchObject([{ activity: "idle", settledOutputPosition: null }, { activity: "idle", settledOutputPosition: expect.any(Number) }])
  } finally {
    read.resolve()
    projection.dispose()
  }
})

test("a workflow agent's status reads interrupted from its cut, while the store that saves the cut is held", async () => {
  const reader = asAsyncEventReadSurface(inMemoryEventReader([]))
  const held = Promise.withResolvers<void>()
  let saving: Promise<void> | undefined
  const unregister = registerLiveSessionControl(reader, {
    sessionId: "agent-1", state: async () => "running", deliver: async (_input, decide) => decide("running"), notify: async () => false,
    member: {
      workflowId: "workflow", modules: async () => undefined, backgroundTasks: createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: () => {} }),
      compact: async () => false, interrupt: async () => true, get savingInterrupt() { return saving },
      releaseForegroundBash: () => false, transferForegroundForReplacement: async () => {}, terminateBackgroundWork: () => false,
    },
  })
  const agent = entry({ runnerState: "streaming", streamPhase: "generating", activityStartedAt: 100 })
  const s = store({ "agent-1": agent })
  const out = sink()
  const projection = createStatusProjection({
    ...NOTHING_OWED, sessionStore: s.store, publish: out.publish, outputPosition: out.outputPosition,
    flushOutput: () => held.promise, awaitsContinuation: async () => { await held.promise; return false },
    savingInterrupt: (sessionId) => savingInterrupt(reader, sessionId),
  })
  const activities = () => out.patches.flatMap(({ payload }) => payload.kind === "status.updated" ? [payload.status.activity] : [])
  try {
    saving = held.promise
    // The agent's loop still unwinds, so its entry streams on.
    s.set("agent-1", { ...agent, streamPhase: "waiting" })
    await flush()
    expect(activities()).toEqual(["idle"])
  } finally {
    held.resolve()
    projection.dispose()
    unregister()
  }
})

// The interrupt left the session idle and parked on nothing (PI-INTERACTION-331). Only its store entry changes from here on.
test.each(["stored", "still saving"] as const)("an interrupted session works while a subagent or a workflow of it works, and for no other background work (cut %s)", async (cut) => {
  const s = store({ "chat-1": entry() })
  const out = sink()
  const saving = Promise.withResolvers<void>()
  const projection = createStatusProjection({
    sessionStore: s.store, publish: out.publish, flushOutput: async () => {}, outputPosition: out.outputPosition, ...NOTHING_OWED,
    savingInterrupt: () => cut === "stored" ? undefined : saving.promise,
  })
  const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {}, onAwaitedWorkChanged: (awaitedWork) => s.set("chat-1", entry({ awaitedWork })) })
  const pending = new Promise<never>(() => {})
  const opened = projection.snapshot("chat-1")
  const works = async () => {
    await flush()
    const payload = out.patches.at(-1)?.payload
    // A change that publishes nothing leaves the clients on the snapshot.
    const status = payload?.kind === "status.updated" ? payload.status : await opened
    expect(status).toMatchObject({ activity: "idle", waitingOnBackgroundWork: false })
    return isWorkingStatus(status ?? undefined)
  }
  const subagent = (done: Promise<BackgroundWorkResult>) => { tasks.track({ done, meta: { id: "run", type: "subagent", description: "Review", roleSessionId: "child", model: "test-model" } }) }
  let interruptedBy: PausedBy | undefined
  let interruptionChanged = () => {}
  try {
    await opened
    tasks.track({ done: pending, meta: { id: "server", type: "background_command", description: "bun run dev" } })
    tasks.track({ done: pending, meta: { id: "reply", type: "reply_wait", description: "Waiting on Reviewer" }, wait: true })
    expect(await works()).toBe(false)

    const [first, resumed] = [Promise.withResolvers<BackgroundWorkResult>(), Promise.withResolvers<BackgroundWorkResult>()]
    subagent(first.promise)
    expect(await works()).toBe(true)
    first.resolve({ status: "interrupted", content: "", interruptedBy: "person" })
    expect(await processSettled(tasks, "run")).toBe(true)
    expect(await works()).toBe(false)
    subagent(resumed.promise)
    expect(await works()).toBe(true)

    const workflow = Promise.withResolvers<BackgroundWorkResult>()
    tasks.track({ done: workflow.promise, meta: { id: "workflow", type: "workflow", description: "Build" }, interruption: { interruptedBy: () => interruptedBy, observe: (listener) => { interruptionChanged = listener; return () => {} } } })
    resumed.resolve({ status: "completed", content: "" })
    expect(await processSettled(tasks, "run")).toBe(true)
    expect(await works()).toBe(true)
    interruptedBy = "person"
    interruptionChanged()
    expect(await works()).toBe(false)
    interruptedBy = undefined
    interruptionChanged()
    expect(await works()).toBe(true)
    workflow.resolve({ status: "completed", content: "" })
    expect(await processSettled(tasks, "workflow")).toBe(true)
    expect(await works()).toBe(false)
  } finally {
    saving.resolve()
    projection.dispose()
  }
})
