import { expect, test } from "bun:test"
import { createReviewTotals, type TotalsReader } from "../../../../../src/orchestration/modules/review/totals.js"
import type { ReviewResult, ReviewTotals } from "../../../../../src/protocol/modules/review/index.js"
import type { FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { statusCursor, type StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"

const settled = () => new Promise<void>(resolve => setImmediate(resolve))
const size = (files: number): ReviewTotals => ({ files, additions: files * 10, deletions: files })
const status = (activity: StatusView["activity"]): StatusView => ({
  activity, activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0, activeBackgroundCommands: [],
  activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
  accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
})

/** The owner over reads that the test answers one at a time. */
function harness() {
  const live = { enabled: true }
  const listeners = new Set<(event: FrontendEvent) => void>()
  const reads: { readonly sessionId: string; readonly signal: AbortSignal; answer(result: ReviewResult<ReviewTotals>): Promise<void>; fail(): Promise<void> }[] = []
  const published: RuntimeUiPatchInput[] = []
  const read: TotalsReader = (sessionId, signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { reject(signal.reason) })
    reads.push({
      sessionId, signal,
      answer: result => { resolve(result); return settled() },
      fail: () => { reject(new Error("Git ended")); return settled() },
    })
  })
  const totals = createReviewTotals({
    enabled: () => live.enabled,
    onFrontendEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    publish: input => { published.push(input); return undefined },
  }, read)
  totals.start()
  const activity = (sessionId: string, value: StatusView["activity"]) => {
    for (const listener of listeners) listener({ type: "patch", patch: { cursor: statusCursor(sessionId), position: 1, prevPosition: 0, payload: { kind: "status.updated", status: status(value) } } })
  }
  return {
    totals, reads, live, listeners,
    /** The published totals of each patch, by session. */
    published: () => published.map(({ cursor, payload }) => [cursor.scope === "session" && cursor.sessionId, payload.kind === "review.totals.changed" && payload.totals]),
    select(enabled: boolean) { live.enabled = enabled; totals.selectionChanged(); return settled() },
    turn(sessionId: string) { activity(sessionId, "thinking"); activity(sessionId, "executing_tools"); activity(sessionId, "idle") },
  }
}

test("a session is read when a client takes its view and when its turn ends, and never before a client took it", async () => {
  const { totals, reads, published, turn } = harness()
  turn("chat")
  totals.refresh("chat")
  expect(reads).toHaveLength(0)
  expect(totals.take("chat")).toBeNull()
  expect(reads.map(read => read.sessionId)).toEqual(["chat"])
  await reads[0]?.answer({ ok: true, value: size(3) })
  expect(published()).toEqual([["chat", size(3)]])
  turn("other")
  expect(reads).toHaveLength(1)
  turn("chat")
  expect(reads).toHaveLength(2)
  await reads[1]?.answer({ ok: true, value: size(3) })
  expect(published()).toHaveLength(1)
  expect(totals.take("chat")).toEqual(size(3))
  await totals.dispose()
})

test("a turn that runs when the client takes the view still ends with a read", async () => {
  const { totals, reads, listeners, turn } = harness()
  const [listener] = listeners
  listener?.({ type: "patch", patch: { cursor: statusCursor("chat"), position: 1, prevPosition: 0, payload: { kind: "status.updated", status: status("thinking") } } })
  totals.take("chat")
  await reads[0]?.answer({ ok: true, value: size(1) })
  listener?.({ type: "patch", patch: { cursor: statusCursor("chat"), position: 2, prevPosition: 1, payload: { kind: "status.removed" } } })
  expect(reads).toHaveLength(2)
  await reads[1]?.answer({ ok: true, value: size(1) })
  // A settled status that repeats ends no second turn.
  listener?.({ type: "patch", patch: { cursor: statusCursor("chat"), position: 3, prevPosition: 2, payload: { kind: "status.updated", status: status("idle") } } })
  expect(reads).toHaveLength(2)
  turn("chat")
  expect(reads).toHaveLength(3)
  await totals.dispose()
})

test("triggers during a read give one more read after it, and two sessions at most are read at once", async () => {
  const { totals, reads, published } = harness()
  totals.take("a")
  for (let i = 0; i < 5; i++) totals.refresh("a")
  for (const id of ["b", "c", "d"]) totals.take(id)
  expect(reads.map(read => read.sessionId)).toEqual(["a", "b"])
  await reads[0]?.answer({ ok: true, value: size(1) })
  // The sessions that waited longer go first.
  expect(reads.map(read => read.sessionId)).toEqual(["a", "b", "c"])
  for (let at = 1; at < reads.length; at++) await reads[at]?.answer({ ok: true, value: size(at + 1) })
  expect(reads.map(read => read.sessionId)).toEqual(["a", "b", "c", "d", "a"])
  expect(published().at(-1)).toEqual(["a", size(5)])
  await totals.dispose()
})

test("a failed read keeps the last totals, says nothing to a client, and the next trigger reads again", async () => {
  const { totals, reads, published } = harness()
  totals.take("chat")
  await reads[0]?.answer({ ok: true, value: size(2) })
  totals.refresh("chat")
  await reads[1]?.answer({ ok: false, kind: "revision-gone", error: "Gone" })
  totals.refresh("chat")
  await reads[2]?.fail()
  expect(published()).toHaveLength(1)
  expect(totals.take("chat")).toEqual(size(2))
  await reads[3]?.answer({ ok: true, value: size(0) })
  expect(published().at(-1)).toEqual(["chat", size(0)])
  await totals.dispose()
})

test("turning the module off ends its reads, and turning it on again makes up for what it missed", async () => {
  const { totals, reads, published, select, turn } = harness()
  totals.take("running")
  totals.take("settled")
  totals.take("untouched")
  await reads[1]?.answer({ ok: true, value: size(1) })
  await reads[2]?.answer({ ok: true, value: size(1) })
  await select(false)
  expect(reads[0]?.signal.aborted).toBe(true)
  turn("settled")
  expect(reads).toHaveLength(3)
  await select(true)
  expect(reads.slice(3).map(read => read.sessionId)).toEqual(["running", "settled"])
  expect(published()).toHaveLength(2)
  await totals.dispose()
  expect(reads.slice(3).every(read => read.signal.aborted)).toBe(true)
  turn("settled")
  totals.refresh("untouched")
  expect(reads).toHaveLength(5)
})
