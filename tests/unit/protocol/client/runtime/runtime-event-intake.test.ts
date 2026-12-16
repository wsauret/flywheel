import assert from "node:assert/strict"
import test from "node:test"
import { decodeRuntimeEventFrame } from "../../../../../src/protocol/client/runtime/runtime-event-intake.js"
import { runtimeUiPatchFixtures } from "../../runtime-ui-patch-fixtures.js"

test("accepts every canonical patch fixture without changing its wire fields", () => {
  for (const patch of runtimeUiPatchFixtures) {
    const frame = { type: "patch", patch } as const
    assert.deepEqual(decodeRuntimeEventFrame(frame), { kind: "frame", frame })
  }
})

test("skips unsupported event and patch discriminators with metadata only", () => {
  assert.deepEqual(decodeRuntimeEventFrame({ type: "runtime.future", body: "private" }), {
    kind: "unsupported",
    diagnostic: { kind: "unsupported_event", eventType: "runtime.future" },
  })
  assert.deepEqual(decodeRuntimeEventFrame({
    type: "patch",
    patch: {
      cursor: { scope: "future", domain: "background" },
      payload: { kind: "background.row.removed", body: "private" },
    },
  }), {
    kind: "unsupported",
    diagnostic: {
      kind: "unsupported_patch",
      cursor: { scope: "future", domain: "background" },
      payloadKind: "background.row.removed",
    },
  })
  assert.deepEqual(decodeRuntimeEventFrame({
    type: "patch",
    patch: {
      cursor: { scope: "session", domain: "future", sessionId: "session-a" },
      payload: { kind: "background.row.removed", body: "private" },
    },
  }), {
    kind: "unsupported",
    diagnostic: {
      kind: "unsupported_patch",
      cursor: { scope: "session", domain: "future", sessionId: "session-a" },
      payloadKind: "background.row.removed",
    },
  })
})

test("skips a patch of an unknown kind by its discriminators alone, and reports only the cursor descriptor", () => {
  assert.deepEqual(decodeRuntimeEventFrame({
    type: "patch",
    patch: {
      cursor: { scope: "session", domain: "background", future: "private" },
      payload: { kind: "future.changed", body: "private" },
    },
  }), {
    kind: "unsupported",
    diagnostic: {
      kind: "unsupported_patch",
      cursor: { scope: "session", domain: "background" },
      payloadKind: "future.changed",
    },
  })
})

test("rejects malformed known frames", () => {
  const patch = {
    cursor: { scope: "session", domain: "background", sessionId: "session-a" },
    position: 4,
    prevPosition: 3,
    payload: { kind: "background.row.removed", rowId: "row-1" },
  }
  assert.throws(() => decodeRuntimeEventFrame({ type: "patch", patch: { ...patch, position: "4" } }))
  assert.throws(() => decodeRuntimeEventFrame({ type: "patch", patch: { ...patch, cursor: { ...patch.cursor, scope: 7 } } }))
  assert.throws(() => decodeRuntimeEventFrame({ type: "patch", patch: { ...patch, payload: { ...patch.payload, kind: 7 } } }))
  assert.throws(() => decodeRuntimeEventFrame({ type: 7 }))
  assert.throws(() => decodeRuntimeEventFrame(null))
  assert.throws(() => decodeRuntimeEventFrame({
    type: "patch",
    patch: {
      cursor: { scope: "session", domain: "status", sessionId: "session-a" },
      position: 1,
      prevPosition: 0,
      payload: { kind: "status.updated" },
    },
  }))
  assert.throws(() => decodeRuntimeEventFrame({
    type: "patch",
    patch: {
      cursor: { scope: "session", domain: "session", sessionId: "session-a" },
      position: 1,
      prevPosition: 0,
      payload: { kind: "session.added" },
    },
  }))
  assert.throws(() => decodeRuntimeEventFrame({ type: "patch", patch: {} }))
})

test("accepts the connected frame, which carries nothing beside its type", () => {
  const frame = { type: "runtime.connected" } as const
  assert.deepEqual(decodeRuntimeEventFrame(frame), { kind: "frame", frame })
})
