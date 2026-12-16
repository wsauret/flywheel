import { describe, expect, test } from "bun:test"
import type { RuntimeCursorIdentity, RuntimeUiPatch, RuntimeUiPatchPayload } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { createCursorIntake, type RecoveryRequest } from "../../../../../src/protocol/client/runtime/cursor-intake.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"

const CURSOR: RuntimeCursorIdentity = { scope: "session", domain: "output", sessionId: "s1" }

/** A real output-domain payload whose identity rides in the append target's
 *  blockId, so applied order is observable without asserting a fake shape. */
function patch(position: number, prevPosition: number, id = `b${position}`): RuntimeUiPatch {
  return {
    cursor: CURSOR,
    position,
    prevPosition,
    payload: { kind: "output.delta", delta: { visibleMessageCount: 1, blocks: [{ kind: "append-content", index: 0, blockId: id, contentOffset: 0, text: id }] } },
  }
}

function payloadId(payload: RuntimeUiPatchPayload): string {
  if (payload.kind !== "output.delta") return payload.kind
  const change = payload.delta.blocks[0]
  return change?.kind === "append-content" ? change.blockId : payload.kind
}

function invalidate(position: number, prevPosition: number): RuntimeUiPatch {
  return { cursor: CURSOR, position, prevPosition, payload: { kind: "runtime.invalidate", reason: "overflow" } }
}

/** Collects what a receiver applied and what it asked to recover, plus a hand
 *  driven clock so a gap deadline is exercised without waiting for one. */
function harness(overrides: Partial<Parameters<typeof createCursorIntake>[0]> = {}) {
  const applied: RuntimeUiPatchPayload[] = []
  const recovered: RecoveryRequest[] = []
  let fire: (() => void) | undefined
  const intake = createCursorIntake({
    cursor: CURSOR,
    onApply: (delivered) => applied.push(delivered.payload),
    onRecover: (request) => recovered.push(request),
    setTimer: (run) => {
      fire = run
      // A genuine handle keeps the harness assertion-free; cleared at once so
      // no real timer ever fires in a unit test.
      const timer = setTimeout(() => {}, 0)
      clearTimeout(timer)
      return timer
    },
    clearTimer: () => {
      fire = undefined
    },
    ...overrides,
  })
  const ids = (): string[] => applied.map(payloadId)
  return { intake, recovered, ids, elapseGapDeadline: () => fire?.() }
}

describe("cursor intake", () => {
  test("seeding drains covered predecessors in publication order and discards covered patches", () => {
    const h = harness()
    h.intake.accept(patch(5, 3))
    h.intake.accept(patch(3, 1))
    h.intake.accept(patch(1, 0))
    h.intake.seed(2)
    h.elapseGapDeadline()
    expect(h.ids()).toEqual(["b3", "b5"])
    expect(h.intake.heldPosition).toBe(5)
    expect(h.intake.pendingCount).toBe(0)
    expect(h.recovered).toEqual([])
  })

  test("a new cursor's zero predecessor applies above a nonzero workspace watermark", () => {
    const h = harness()
    h.intake.seed(10)
    expect(h.intake.accept(patch(11, 0))).toBe("applied")
    expect(h.intake.accept(patch(12, 11))).toBe("applied")
    expect(h.ids()).toEqual(["b11", "b12"])
    expect(h.intake.heldPosition).toBe(12)
  })

  test("a snapshot-covered predecessor closes a gap, cancels recovery and advances each held position once in order", () => {
    const applied: Array<{ id: string; position: number; heldPosition: number | null }> = []
    const h = harness({
      onApply: (delivered) => { applied.push({ id: payloadId(delivered.payload), position: delivered.position, heldPosition: h.intake.heldPosition }) },
    })

    h.intake.seed(10)
    expect(h.intake.accept(patch(13, 12))).toBe("gap")
    h.intake.accept(patch(12, 11))
    h.intake.accept(patch(12, 11))
    expect(h.intake.pendingCount).toBe(2)
    expect(applied).toEqual([])
    expect(h.intake.accept(patch(11, 9))).toBe("applied")
    expect(h.intake.accept(patch(11, 9))).toBe("stale")
    expect(h.intake.pendingCount).toBe(0)
    h.elapseGapDeadline()
    expect(h.recovered).toEqual([])

    expect(applied).toEqual([
      { id: "b11", position: 11, heldPosition: 11 },
      { id: "b12", position: 12, heldPosition: 12 },
      { id: "b13", position: 13, heldPosition: 13 },
    ])
  })

  test("recovers when a gap stays open past the deadline", () => {
    const h = harness()
    h.intake.seed(10)
    h.intake.accept(patch(12, 11))
    // Still waiting for the missing patch.
    expect(h.recovered.length).toBe(0)

    h.elapseGapDeadline()
    expect(h.recovered.length).toBe(1)
    expect(h.recovered[0]?.reason).toBe("gap_unclosed")
    expect(h.recovered[0]?.policy).toBe("durable-resnapshot")
    // Held patches are void once recovery is requested.
    expect(h.intake.pendingCount).toBe(0)
  })

  test("recovers when held patches overflow the bound", () => {
    const h = harness({ maxHeldPatches: 3 })
    h.intake.seed(10)
    for (let position = 12; position <= 15; position += 1) h.intake.accept(patch(position, position - 1))
    expect(h.recovered.length).toBe(1)
    expect(h.recovered[0]?.reason).toBe("held_overflow")
  })

  test("a lane break voids the cursor and asks for no read, and the next lane's seed anchors what arrived meanwhile", () => {
    const h = harness()
    h.intake.seed(10)
    h.intake.accept(patch(11, 10))
    expect(h.intake.accept({ cursor: { scope: "workspace", domain: "runtime" }, position: 0, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "reconnect_required" } })).toBe("applied")
    expect(h.recovered).toEqual([])
    expect(h.intake.heldPosition).toBeNull()
    expect(h.intake.accept(patch(14, 13))).toBe("unseeded")
    h.intake.seed(13)
    expect(h.ids()).toEqual(["b11", "b14"])
  })

  test("ignores covered invalidations but recovers a newer one across a missing predecessor", () => {
    const h = harness()
    h.intake.seed(10)
    expect(h.intake.accept(invalidate(9, 8))).toBe("stale")
    expect(h.intake.accept(invalidate(10, 9))).toBe("stale")
    expect(h.recovered).toEqual([])
    expect(h.intake.accept(invalidate(12, 11))).toBe("applied")
    expect(h.recovered.map((request) => request.reason)).toEqual(["runtime_invalidated"])
    expect(h.ids()).toEqual([])
    expect(h.intake.pendingCount).toBe(0)
  })

  test("rejects a patch addressed to a different cursor", () => {
    const h = harness()
    h.intake.seed(10)
    const foreign: RuntimeUiPatch = { ...patch(11, 10), cursor: { scope: "session", domain: "output", sessionId: "other" } }
    expect(h.intake.accept(foreign)).toBe("gap")
    expect(h.ids()).toEqual([])
  })

  test("recovers when a seed never arrives and held patches overflow", () => {
    // The read behind the seed failed. Without liveness here the cursor buffers
    // every patch forever: it cannot classify a gap with no held position, so
    // nothing would ever ask for recovery again and the pane stays blank on a
    // perfectly healthy socket.
    const h = harness({ maxHeldPatches: 3 })
    for (let position = 11; position <= 15; position += 1) h.intake.accept(patch(position, position - 1))
    expect(h.recovered.length).toBe(1)
    expect(h.recovered[0]?.reason).toBe("held_overflow")
  })

  test("recovers when a seed never arrives within the deadline", () => {
    const h = harness()
    expect(h.intake.accept(patch(11, 10))).toBe("unseeded")
    h.elapseGapDeadline()
    expect(h.recovered.length).toBe(1)
    expect(h.recovered[0]?.reason).toBe("gap_unclosed")
    // The read already out may answer from before the held patch, so its seed
    // still drains it.
    h.intake.seed(10)
    expect(h.ids()).toEqual(["b11"])
  })

  test("a read that is out holds early patches past the deadline for its own seed", () => {
    const h = harness()
    h.intake.beginRead()
    expect(h.intake.accept(patch(11, 10))).toBe("unseeded")
    h.elapseGapDeadline()
    expect(h.recovered).toEqual([])
    h.intake.seed(10)
    expect(h.ids()).toEqual(["b11"])
  })

  test("a read abandoned without a seed gives its held patches the deadline back", () => {
    const h = harness()
    h.intake.beginRead()
    h.intake.accept(patch(11, 10))
    h.intake.abandonRead()
    h.elapseGapDeadline()
    expect(h.recovered.map((request) => request.reason)).toEqual(["gap_unclosed"])
  })
})

describe("cursor intake over a publish-on-change sequencer", () => {
  test("suppressed repeats never open a gap", () => {
    const sequencer = createRuntimeUiPatchSequencer({ publishOnChange: true })
    const cursor = { scope: "workspace", domain: "chat_default" } as const
    const value = (kind: "pending" | "none"): RuntimeUiPatchPayload => ({ kind: "chat_default.changed", chatDefault: { kind } })
    const applied: string[] = []
    const recovered: RecoveryRequest[] = []
    let timers = 0
    const intake = createCursorIntake({
      cursor,
      onApply: (delivered) => { if (delivered.payload.kind === "chat_default.changed") applied.push(delivered.payload.chatDefault.kind) },
      onRecover: (request) => recovered.push(request),
      setTimer: () => {
        timers += 1
        const timer = setTimeout(() => {}, 0)
        clearTimeout(timer)
        return timer
      },
      clearTimer: () => {},
    })
    const deliver = (payload: RuntimeUiPatchPayload): void => {
      const published = sequencer.publish({ cursor, payload })
      if (published) intake.accept(published)
    }
    intake.seed(sequencer.snapshotPosition({ kind: "cursor", cursor }))
    deliver(value("pending"))
    deliver(value("pending"))
    // Another cursor advances the global position between this cursor's patches.
    sequencer.publish({ cursor: { scope: "workspace", domain: "git" }, payload: { kind: "git.changed", git: { directories: { "/project": { branch: "main" } } } } })
    deliver(value("none"))
    intake.seed(sequencer.snapshotPosition({ kind: "cursor", cursor }))
    deliver(value("pending"))
    expect(applied).toEqual(["pending", "none", "pending"])
    expect(recovered).toEqual([])
    expect(timers).toBe(0)
  })
})
