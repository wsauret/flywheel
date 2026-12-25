import assert from "node:assert/strict"
import { test } from "node:test"

import { createRuntimeSession } from "../session.js"
import { settle } from "../../../test-support/session-connection-fixture.js"
import { memoryStorage } from "../../../test-support/browser-storage-fixture.js"
import { Socket } from "effect/socket"
import { Layer } from "effect"
import { headlessClient } from "../../../session-host-loader-fixture.js"
import { selectionConnection, waitForSelection } from "../session-selection-fixture.js"
import { recordedQuery } from "../../../../../tests/helpers/runtime-dispatch.js"

test("replacement restores the new-chat surface instead of opening the catalog's default chat", async () => {
  const connection = selectionConnection()
  const session = createRuntimeSession({ connection, initialNewChat: true })
  try {
    await settle()
    connection.publishCatalog()
    await settle()
    assert.equal(session.sessionId, undefined)
    await session.select("cold-chat")
    assert.equal(session.sessionId, "cold-chat")
  } finally { session.dispose() }
})

test("restored workflow-agent selection resolves its root through detail without catalog membership", async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const restored = selectionConnection([], undefined, async id => {
    if (id === "cold-workflow") { entered.resolve(); await gate.promise }
  })
  const session = createRuntimeSession({ connection: restored, initialSessionId: "cold-workflow" })
  try {
    await entered.promise
    restored.publishCatalog()
    await settle()
    assert.equal(session.sessionId, "cold-workflow")
    assert.notEqual(session.opening, undefined)
    gate.resolve()
    await settle()
    assert.equal(session.sessionId, "cold-workflow")
    assert.deepEqual(restored.detailReads, ["cold-workflow", "cold-chat"])
    assert.deepEqual(restored.dispatched, [{ type: "session.activate", sessionId: "cold-chat" }])
    await session.select("cold-chat")
    assert.deepEqual(restored.dispatched, [{ type: "session.activate", sessionId: "cold-chat" }], "the resident member keeps its root held")
  } finally { gate.resolve(); session.dispose() }
})

test("host initial selection overrides the reload place and resolves unlisted or missing ids through detail", async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
  const storage = memoryStorage()
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage })
  try {
    for (const [requested, atNewest] of [["cold-workflow"], ["deleted-chat"], ["cold-subagent"], ["cold-subagent", true], [undefined]] as const) {
      // The place that an earlier release left as its page went away.
      storage.setItem("flywheel.client.reading-state", JSON.stringify({ v: 1, sessionId: "cold-subagent", following: false, top: { index: 584, offset: -7 }, open: [] }))
      const read = Promise.withResolvers<string>()
      const connection = selectionConnection([], undefined, async id => { read.resolve(id) })
      const anchors: unknown[] = []
      headlessClient.setConnection({ ...connection, query: recordedQuery(request => {
        if (request.type === "outputWindow") anchors.push(request.request.range.anchor)
      }, connection.query) })
      const host = {
        socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
        capabilities: { remote: {
          deviceId: "phone",
          snapshot: () => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" as const }, runtimes: [] }),
          onChange: () => () => {}, pair: async () => {}, setLabel: async () => {}, select() {}, forget: async () => {},
          createProject: async (runtimeId: string) => ({ runtimeId, placementId: "created" }),
        } }, ...(requested === undefined ? {} : { initialSessionId: requested }), ...(atNewest ? { initialAtNewest: true as const } : {}),
      }
      const handle = headlessClient.mountForTest(host)
      try {
        assert.equal(await read.promise, requested ?? "cold-subagent")
        const expected = requested === undefined ? "cold-subagent" : requested === "deleted-chat" ? "cold-chat" : requested
        await waitForSelection(headlessClient.session, expected)
        assert.equal(headlessClient.session.sessionId, expected)
        assert.deepEqual(anchors[0], expected === "cold-subagent" && !atNewest ? { kind: "atIndex", blockIndex: 584 } : { kind: "tail" })
        assert.deepEqual(headlessClient.session.sessions.map(row => row.id), ["cold-chat"])
        if (requested) assert.equal(connection.detailReads[0], requested)
      } finally {
        handle.dispose()
      }
    }
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else Reflect.deleteProperty(globalThis, "document")
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
})

test("explicit selection wins over pending restored detail", async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const connection = selectionConnection([], undefined, async id => {
    if (id === "cold-workflow") { entered.resolve(); await gate.promise }
  })
  const session = createRuntimeSession({ connection, initialSessionId: "cold-workflow" })
  await entered.promise
  await session.select("cold-chat")
  gate.resolve()
  await settle()
  assert.equal(session.sessionId, "cold-chat")
  // The restored session stays resident after the pane left it, so the read
  // that answered after the move is kept for a return.
  assert.deepEqual(connection.dispatched, [{ type: "session.activate", sessionId: "cold-chat" }])
  session.dispose()
})
