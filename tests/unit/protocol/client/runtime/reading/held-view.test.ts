import { describe, expect, jest, spyOn, test } from "bun:test"
import type { FrontendEvent } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeCallTimeout } from "../../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { createHeldView, type HeldViewOptions } from "../../../../../../src/protocol/client/runtime/reading/held-view.js"
import { createRuntimeUiPatchSequencer } from "../../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { updatesCursor, type UpdateStatusView } from "../../../../../../src/protocol/runtime/update-protocol-types.js"
import { fakeLanes, LANE_BREAK } from "../../../../../helpers/fake-lanes.js"

const update = (revision: number): UpdateStatusView => ({ revision, autoInstall: { persisted: true, forcedOff: false, effective: true }, status: { kind: "idle" } })

function harness(options: { readonly open?: boolean; readonly adopt?: HeldViewOptions<UpdateStatusView>["adopt"] } = {}) {
  const sequencer = createRuntimeUiPatchSequencer()
  const cursor = updatesCursor()
  const lanes = fakeLanes(options)
  const listeners = new Set<(event: FrontendEvent) => void>()
  const reads: Array<PromiseWithResolvers<{ view: UpdateStatusView; position: number }>> = []
  const changes: Array<{ revision: number; source: string }> = []
  const diagnostics: string[] = []
  const held = createHeldView<UpdateStatusView>({
    client: { onLane: lanes.onLane, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } },
    cursor,
    read: () => {
      const read = Promise.withResolvers<{ view: UpdateStatusView; position: number }>()
      reads.push(read)
      return read.promise
    },
    adopt: options.adopt ?? ((payload) => (payload.kind === "update.changed" ? payload.update : undefined)),
    changed: (view, source) => { changes.push({ revision: view.revision, source }) },
    label: "update status",
    onDiagnostic: (message) => { diagnostics.push(message) },
  })
  const emit = (event: FrontendEvent) => { for (const listener of listeners) listener(event) }
  return {
    held,
    lanes,
    reads,
    changes,
    diagnostics,
    emit,
    publish: (view: UpdateStatusView) => emit({ type: "patch", patch: sequencer.publish({ cursor, payload: { kind: "update.changed", update: view } }) }),
    position: () => sequencer.snapshotPosition({ kind: "cursor", cursor }),
    /** Publishes one patch that no listener receives. */
    skip: (view: UpdateStatusView) => { sequencer.publish({ cursor, payload: { kind: "update.changed", update: view } }) },
  }
}

describe("held view", () => {
  test("reads once per lane, folds each patch into the previous view and keeps the result until the next lane answers", async () => {
    const previous: Array<number | undefined> = []
    // Each patch folds its revision into the held one, as a module domain's payload does.
    const h = harness({
      open: false,
      adopt: (payload, _position, current) => {
        if (payload.kind !== "update.changed") return undefined
        previous.push(current?.revision)
        return { ...payload.update, revision: (current?.revision ?? 0) + payload.update.revision }
      },
    })
    try {
      expect(h.reads).toHaveLength(0)
      h.lanes.open()
      expect(h.reads).toHaveLength(1)
      h.reads[0]!.resolve({ view: update(1), position: h.position() })
      await h.held.ready
      h.publish(update(10))
      h.publish(update(100))
      expect(previous).toEqual([1, 11])
      expect(h.held.view).toEqual(update(111))
      expect(h.changes).toEqual([{ revision: 1, source: "read" }, { revision: 11, source: "patch" }, { revision: 111, source: "patch" }])
      h.lanes.end()
      h.emit(LANE_BREAK)
      expect(h.reads).toHaveLength(1)
      h.lanes.open()
      expect(h.reads).toHaveLength(2)
      expect(h.held.view).toEqual(update(111))
    } finally { h.held.dispose() }
  })

  test("a timed-out first read fills the view after backoff without a new lane", async () => {
    jest.useFakeTimers()
    const h = harness()
    try {
      h.reads[0]!.reject(RuntimeCallTimeout.forDeadline(5_000))
      await h.held.ready
      expect(h.held.view).toBeUndefined()
      expect(jest.getTimerCount()).toBe(1)
      jest.runOnlyPendingTimers()
      await Promise.resolve()
      expect(h.reads).toHaveLength(2)
      h.reads[1]!.resolve({ view: update(2), position: h.position() })
      await Promise.resolve()
      expect(h.held.view).toEqual(update(2))
      expect(h.diagnostics).toEqual(["update status read failed"])
    } finally { h.held.dispose(); jest.useRealTimers() }
  })

  test("a lost read is silent and schedules no retry, but a failure on the new lane is reported", async () => {
    const clock = spyOn(globalThis, "setTimeout")
    const h = harness()
    try {
      h.reads[0]!.reject(new RuntimeLaneLost(new Error("lane ended")))
      await h.held.ready
      expect(clock).not.toHaveBeenCalled()
      expect(h.diagnostics).toEqual([])
      h.lanes.open()
      h.reads[1]!.reject(new Error("the runtime could not read updates"))
      await Promise.resolve()
      await Promise.resolve()
      expect(h.diagnostics).toEqual(["update status read failed"])
    } finally { h.held.dispose(); clock.mockRestore() }
  })

  test("a lane break or disposal cancels backoff, and the next lane reads immediately", async () => {
    jest.useFakeTimers()
    try {
      for (const boundary of ["lane", "dispose"] as const) {
        const h = harness()
        try {
          h.reads[0]!.reject(RuntimeCallTimeout.forDeadline(5_000))
          await h.held.ready
          expect(jest.getTimerCount()).toBe(1)
          if (boundary === "lane") {
            h.lanes.end()
            h.emit(LANE_BREAK)
            expect(h.reads).toHaveLength(1)
          } else h.held.dispose()
          expect(jest.getTimerCount()).toBe(0)
          if (boundary === "lane") {
            h.lanes.open()
            expect(h.reads).toHaveLength(2)
          }
        } finally { h.held.dispose() }
      }
    } finally { jest.useRealTimers() }
  })

  test("a gap reads again at once, and a patch that arrives while that read is out lands on top of its answer", async () => {
    const h = harness()
    h.reads[0]!.resolve({ view: update(1), position: h.position() })
    await h.held.ready
    // One patch the client never sees opens a gap before the next one.
    h.skip(update(2))
    h.publish(update(3))
    expect(h.reads).toHaveLength(2)
    const answeredAt = h.position()
    h.publish(update(4))
    h.reads[1]!.resolve({ view: update(3), position: answeredAt })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.held.view).toEqual(update(4))
    expect(h.changes.at(-1)).toEqual({ revision: 4, source: "patch" })
  })

  test("an equal reread keeps the held view's reference, and still settles a failed reread", async () => {
    const h = harness()
    try {
      const first = update(1)
      h.reads[0]!.resolve({ view: first, position: h.position() })
      await h.held.ready
      const failed = h.held.refresh()
      h.reads[1]!.reject(new Error("offline"))
      await failed
      expect(h.held.reading).toMatchObject({ kind: "ready", newer: { kind: "failed" } })
      const equal = h.held.refresh()
      h.reads[2]!.resolve({ view: update(1), position: h.position() })
      await equal
      expect(h.held.view).toBe(first)
      const { reading } = h.held
      expect(reading).toEqual({ kind: "ready", value: first })
      expect(reading.kind === "ready" && reading.value).toBe(first)
      const changed = h.held.refresh()
      h.reads[3]!.resolve({ view: update(2), position: h.position() })
      await changed
      expect(h.held.view).toEqual(update(2))
    } finally { h.held.dispose() }
  })

  test("an overflow invalidation reads again at once", async () => {
    const h = harness()
    h.reads[0]!.resolve({ view: update(1), position: h.position() })
    await h.held.ready
    h.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "runtime" }, position: h.position() + 1, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "overflow" } } })
    expect(h.reads).toHaveLength(2)
  })
})
