import assert from "node:assert/strict"
import { test } from "node:test"

import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { runtimeDispatch } from "../../../../../tests/helpers/runtime-dispatch.js"
import { statusView } from "../../../../../tests/helpers/runtime-views.js"
import { waitUntil } from "../../input/exit-document-fixture.js"
import { actionKey } from "../../action-key.js"
import { createClientActions } from "../../actions.js"
import { blockIds, residentConnection, text } from "../residents/resident-connection-fixture.js"
import { createWorkspace } from "../client-workspace.js"

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve) })

/** Two views over one workspace (ARCH-PROTOCOL-088), the first one in the center. */
async function twoViews(connection: RuntimeConnection, beside: string) {
  const workspace = createWorkspace({ connection })
  const center = workspace.openView({ initialSessionId: "chat-0" })
  const side = workspace.openView({ initialSessionId: beside })
  await settle()
  const signals = { center: 0, side: 0 }
  center.onChange(() => { signals.center += 1 })
  side.onChange(() => { signals.side += 1 })
  /** Which views `change` signals. */
  const signalled = async (change: () => void) => {
    Object.assign(signals, { center: 0, side: 0 })
    change()
    await settle()
    return { center: signals.center > 0, side: signals.side > 0 }
  }
  return { workspace, center, side, signalled }
}

test("a delta signals only the view that shows its session, and no view for a session that none shows", async () => {
  const fake = residentConnection(4)
  const { workspace, center, side, signalled } = await twoViews(fake.connection, "chat-2")
  try {
    await side.select("chat-1")
    await settle()
    assert.deepEqual([blockIds(center), blockIds(side)], [["chat-0-1"], ["chat-1-1"]])
    assert.deepEqual(await signalled(() => { fake.append("chat-0", text("chat-0-2")) }), { center: true, side: false })
    assert.deepEqual(await signalled(() => { fake.append("chat-1", text("chat-1-2")) }), { center: false, side: true })
    assert.deepEqual([blockIds(center), blockIds(side)], [["chat-0-1", "chat-0-2"], ["chat-1-1", "chat-1-2"]])
    assert.notEqual(workspace.memory("chat-2"), undefined, "the session that the view left stays resident")
    assert.deepEqual(await signalled(() => { fake.append("chat-2", text("chat-2-2")) }), { center: false, side: false })
    assert.deepEqual(await signalled(() => { fake.append("chat-3", text("chat-3-2")) }), { center: false, side: false })
  } finally { workspace.dispose() }
})

test("a sent message signals only the view that shows its session, and no view once none does", async () => {
  const fake = residentConnection(3)
  const { workspace, center, side, signalled } = await twoViews(fake.connection, "chat-1")
  /** The runtime shows the sent message `id` back in its session. */
  const adopt = (sessionId: string, id: string) => signalled(() => {
    fake.append(sessionId, { kind: "userMessage", id: `row:${id}`, content: "hello", timestamp: 0, pending: false, injected: false, submissionIds: [id] })
  })
  const sent = async () => {
    await center.send("hello")
    const [entry] = center.localSubmissions
    assert.ok(entry)
    return entry.id
  }
  try {
    let id = ""
    assert.deepEqual(await signalled(() => { void sent().then((entry) => { id = entry }) }), { center: true, side: false })
    assert.deepEqual(await adopt("chat-0", id), { center: true, side: false })
    assert.deepEqual(center.localSubmissions, [])
    id = await sent()
    await center.select("chat-2")
    await settle()
    assert.deepEqual(await adopt("chat-0", id), { center: false, side: false })
    await side.select("chat-0")
    assert.deepEqual(side.localSubmissions, [], "the hidden message retired")
  } finally { workspace.dispose() }
})

test("a status signals the view that shows its session, and every view when the session starts or stops working", async () => {
  const fake = residentConnection(2)
  const { workspace, side, signalled } = await twoViews(fake.connection, "chat-1")
  try {
    assert.deepEqual(await signalled(() => { fake.publishStatus("chat-1", statusView("thinking")) }), { center: true, side: true })
    assert.equal(side.busy, true)
    assert.deepEqual(await signalled(() => { fake.publishStatus("chat-1", statusView("generating")) }), { center: false, side: true })
    assert.equal(side.activity, "generating")
    assert.deepEqual(await signalled(() => { fake.publishStatus("chat-1", statusView("idle")) }), { center: true, side: true })
  } finally { workspace.dispose() }
})

test("two views keep both sessions resident from a page load on, over a lane break and past the resident capacity", async () => {
  const fake = residentConnection(10)
  // No list names a subagent, so only the view that shows it protects it.
  const { workspace, center, side } = await twoViews(fake.connection, "child")
  try {
    assert.deepEqual([center.sessionId, side.sessionId], ["chat-0", "child"])
    const transcript = side.transcript
    assert.deepEqual(blockIds(side), ["child-1"])
    for (let index = 1; index < 10; index += 1) await center.select(`chat-${index}`)
    assert.equal(workspace.memory("chat-1"), undefined, "the least recently used hidden session left")
    fake.breakLane()
    fake.append("child", text("child-2"))
    fake.openLane()
    await settle()
    assert.equal(side.transcript, transcript)
    assert.deepEqual([blockIds(center), blockIds(side)], [["chat-9-1"], ["child-1", "child-2"]])
    assert.equal(fake.claims().includes("session.release chat-0"), false, "the child's root keeps its runner")
  } finally { workspace.dispose() }
})

test("a session that one view leaves stays live in the other view that shows it", async () => {
  const fake = residentConnection(2)
  const { workspace, center, side, signalled } = await twoViews(fake.connection, "chat-0")
  try {
    await center.select("chat-1")
    await settle()
    assert.deepEqual(await signalled(() => { fake.append("chat-0", text("chat-0-2")) }), { center: false, side: true })
    assert.deepEqual(blockIds(side), ["chat-0-1", "chat-0-2"])
  } finally { workspace.dispose() }
})

test("an action that runs in one view is busy in both, and a second tap in the other view joins it", async () => {
  const fake = residentConnection(2)
  const gate = Promise.withResolvers<void>()
  const compacted: string[] = []
  const { workspace, center, side } = await twoViews({ ...fake.connection, dispatch: runtimeDispatch({
    "chat.compact": async ({ sessionId }) => { compacted.push(sessionId); await gate.promise; return { ok: true as const } },
  }, fake.connection.dispatch) }, "chat-1")
  const [inCenter, inSide] = [center, side].map((session) => createClientActions({ session, connection: fake.connection, capabilities: {}, report() {}, captureSurfaceOpener: () => () => {} }))
  assert.ok(inCenter && inSide)
  try {
    inSide.compact()
    const busy = () => [inCenter, inSide].map((actions) => actions.working(actionKey("compact", "chat-1")))
    assert.deepEqual(busy(), [true, true])
    assert.equal(inCenter.working(actionKey("compact", "chat-0")), false)
    await center.select("chat-1")
    inCenter.compact()
    assert.deepEqual(compacted, ["chat-1"])
    gate.resolve()
    await settle()
    assert.deepEqual(busy(), [false, false])
  } finally { gate.resolve(); workspace.dispose() }
})

test("a session that another client deletes retires only the view that shows it", async () => {
  const fake = residentConnection(3)
  const { workspace, center, side } = await twoViews(fake.connection, "chat-1")
  try {
    const { navigationVersion, transcript } = center
    fake.removedElsewhere("chat-1")
    assert.notEqual(side.sessionId, "chat-1")
    assert.deepEqual(side.notices.map(({ title }) => title), ["Session deleted"])
    assert.equal(workspace.memory("chat-1"), undefined)
    assert.deepEqual([center.sessionId, center.navigationVersion, center.notices.length], ["chat-0", navigationVersion, 0])
    assert.equal(center.transcript, transcript)
  } finally { workspace.dispose() }
})

test("a view that closes while its transcript loads hears no more, and does not keep hidden sessions from their runners", async () => {
  const fake = residentConnection(4)
  const answer = fake.holdWindow("chat-3")
  const { workspace, center, side, signalled } = await twoViews(fake.connection, "chat-1")
  try {
    await center.select("chat-2")
    await center.select("chat-0")
    void side.select("chat-3")
    await settle()
    const before = fake.claims().length
    fake.executorChanged()
    const claimed = () => fake.claims().slice(before)
    await Bun.sleep(10)
    assert.deepEqual(claimed(), ["session.activate chat-0", "session.activate chat-3"], "a hidden session waits for the shown transcripts")
    workspace.closeView(side)
    await waitUntil(() => claimed().includes("session.activate chat-2"))
    answer()
    await settle()
    assert.deepEqual(await signalled(() => { fake.append("chat-3", text("chat-3-2")) }), { center: false, side: false })
    assert.deepEqual(blockIds(center), ["chat-0-1"])
  } finally { answer(); workspace.dispose() }
})
