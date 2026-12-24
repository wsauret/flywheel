import { expect, test } from "bun:test"
import { createStatusProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/status-projection.js"
import { entry, flush, NOTHING_OWED, sink, store } from "../../_status-projection-fixtures.js"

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
