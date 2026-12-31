import assert from "node:assert/strict"
import { test } from "node:test"

import { Layer } from "effect"
import { Socket } from "effect/socket"
import { headlessClient } from "./session-host-loader-fixture.js"
import { selectionConnection } from "./client/session/navigation/session-selection-fixture.js"

const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))

test("a host that asks the client to make sure it is connected leaves the lane decision to the connection and never forces a reconnect", async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage })
  const calls: string[] = []
  const connection = Object.assign(selectionConnection(), {
    resume() { calls.push("resume") },
    reconnect() { calls.push("reconnect") },
  })
  headlessClient.setConnection(connection)
  const handle = headlessClient.mountForTest({
    socket,
    capabilities: {},
  })
  try {
    handle.command({ type: "ensureConnected" })
    assert.deepEqual(calls, [], "commands wait until checkpoint loading finishes")
    await Promise.resolve()
    assert.deepEqual(calls, ["resume"])
  } finally {
    handle.dispose()
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else Reflect.deleteProperty(globalThis, "document")
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
})

test("a host of contract 1, such as an open window of editor extension 0.0.2, is told to update", async () => {
  const root = { textContent: "" }
  const handle = headlessClient.mountForTest({ socket, capabilities: {}, hostContract: 1 }, root)
  try {
    await Promise.resolve()
    assert.equal(root.textContent, "This host is older than the client Flywheel serves. Update the host to continue.")
  } finally {
    handle.dispose()
  }
})
