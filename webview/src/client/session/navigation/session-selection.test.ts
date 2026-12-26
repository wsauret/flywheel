import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"

import { createRuntimeSession } from "../session.js"
import { settle } from "../../../test-support/session-connection-fixture.js"
import { memoryStorage } from "../../../test-support/browser-storage-fixture.js"
import { Socket } from "effect/socket"
import { Layer } from "effect"
import { headlessClient } from "../../../session-host-loader-fixture.js"
import { selectionConnection, waitForSelection } from "../session-selection-fixture.js"
import { createViewProjection } from "../view-state.js"
import { createComposerSessionDrafts } from "../../../app/composer/drafts/composer-session-drafts.js"
import type { InputReloadCheckpoint } from "../../input/input-reload-checkpoint.js"
import { claims, navigationConnection } from "./session-navigation-fixture.js"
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

/** Opens the child of `chat` from `fork`, whose copied card names it, and waits for the child's row. */
async function openFromFork(session: ReturnType<typeof createRuntimeSession>): Promise<void> {
  await settle()
  await session.select("fork")
  await session.select("child", { label: "Review agent", parentSessionId: "fork" })
  await settle()
  assert.equal(session.row("child")?.parentSessionId, "chat")
}

test("a child opened from a forked chat goes back to the fork, also after its row arrived and through a child of its own", async () => {
  const runtime = navigationConnection({ rows: ["chat", "fork"] })
  const session = createRuntimeSession({ connection: runtime.connection })
  const project = createViewProjection()
  const place = () => { const { sessionId, parentSessionId, chatSessionId, rootSessionId } = project(session); return { sessionId, parentSessionId, chatSessionId, rootSessionId } }
  try {
    await openFromFork(session)
    // The runner that serves the child stays the one of the chat that owns it.
    const child = { sessionId: "child", parentSessionId: "fork", chatSessionId: "fork", rootSessionId: "chat" }
    assert.deepEqual(place(), child)
    assert.ok(claims(runtime.dispatched).includes("session.activate chat"))
    await session.select("nested", { label: "Nested agent", parentSessionId: "child" })
    await settle()
    assert.deepEqual(place(), { ...child, sessionId: "nested", parentSessionId: "child" })
    await session.select("child")
    await settle()
    assert.deepEqual(place(), child)
    await session.select("fork")
    assert.deepEqual(place(), { sessionId: "fork", parentSessionId: undefined, chatSessionId: "fork", rootSessionId: "fork" })
  } finally { session.dispose() }
})

test("a child that the person goes to by its id is over the chat that started it, also after a visit from a fork", async () => {
  const runtime = navigationConnection({ rows: ["chat", "fork"] })
  const session = createRuntimeSession({ connection: runtime.connection })
  const project = createViewProjection()
  try {
    await openFromFork(session)
    await session.select("fork")
    await session.select("child")
    await settle()
    assert.equal(project(session).parentSessionId, "chat")
    assert.equal(project(session).chatSessionId, "chat")
  } finally { session.dispose() }
})

test("a retry of a child that failed to open from a fork keeps the fork as its way back", async () => {
  let answer: "fail" | "row" = "fail"
  const runtime = navigationConnection({ rows: ["chat", "fork"], async detail() {
    if (answer === "fail") throw new Error("the read timed out")
    return answer
  } })
  const session = createRuntimeSession({ connection: runtime.connection })
  const project = createViewProjection()
  try {
    await settle()
    await session.select("fork")
    await session.select("child", { label: "Review agent", parentSessionId: "fork" })
    assert.ok(project(session).opening?.failure)
    answer = "row"
    await session.select("child", { label: "Review agent" })
    await settle()
    assert.equal(session.opening, undefined)
    assert.equal(project(session).parentSessionId, "fork")
  } finally { session.dispose() }
})

test("a deleted child returns the pane to the fork it was opened from, whoever deleted it, past a deleted view on the way", async () => {
  for (const [remove, notice] of [
    [async (session: ReturnType<typeof createRuntimeSession>) => session.remove("child"), []],
    [async (_session: ReturnType<typeof createRuntimeSession>, runtime: ReturnType<typeof navigationConnection>) => runtime.deletedElsewhere("child"),
      ["The session you had open was deleted, so Flywheel returned to where you opened it."]],
  ] as const) {
    const runtime = navigationConnection({ rows: ["chat", "fork"] })
    const session = createRuntimeSession({ connection: runtime.connection })
    try {
      await openFromFork(session)
      await remove(session, runtime)
      await settle()
      assert.equal(session.sessionId, "fork")
      assert.deepEqual(session.notices.map(({ message }) => message), notice)
    } finally { session.dispose() }
  }
  const runtime = navigationConnection({ rows: ["chat", "fork"] })
  const session = createRuntimeSession({ connection: runtime.connection })
  try {
    await openFromFork(session)
    await session.select("nested", { label: "Nested agent", parentSessionId: "child" })
    await settle()
    runtime.deletedElsewhere("child")
    runtime.deletedElsewhere("nested")
    await settle()
    assert.equal(session.sessionId, "fork")
  } finally { session.dispose() }
})

test("following a child from a fork leaves the open tabs alone and holds the owner's runner, and going to it by its id opens the owner's tab", async () => {
  const runtime = navigationConnection({ rows: ["chat", "fork", "third"] })
  const session = createRuntimeSession({ connection: runtime.connection, initialSessionId: "third" })
  try {
    await openFromFork(session)
    assert.deepEqual(session.places.ids(), ["third", "fork"])
    assert.ok(claims(runtime.dispatched).includes("session.activate chat"))
    assert.equal(claims(runtime.dispatched).includes("session.release chat"), false)
    await session.select("fork")
    await settle()
    assert.deepEqual(session.places.ids(), ["third", "fork"])
    await session.select("child")
    await settle()
    assert.deepEqual(session.places.ids(), ["third", "fork", "chat"])
  } finally { session.dispose() }
})

test("a page that loads again on a child opens the tab of the chat under it, also when the child's detail arrives before the catalog", async () => {
  const catalog = Promise.withResolvers<void>()
  const runtime = navigationConnection({ rows: ["chat", "fork"], catalog: () => catalog.promise })
  const session = createRuntimeSession({ connection: runtime.connection, initialSessionId: "child", recordedWayBack: (id) => id === "child" ? ["fork"] : undefined })
  try {
    await settle()
    assert.equal(session.rootSessionId, "chat")
    assert.deepEqual(session.places.ids(), [])
    catalog.resolve()
    await settle()
    assert.deepEqual(session.places.ids(), ["fork"])
  } finally { catalog.resolve(); session.dispose() }
})

test("a page that loads again on a child that has finished gives its draft to the fork under it once the catalog arrives, never to the child's owner", async () => {
  const catalog = Promise.withResolvers<void>()
  const runtime = navigationConnection({ rows: ["chat", "fork"], catalog: () => catalog.promise })
  const session = createRuntimeSession({ connection: runtime.connection, initialSessionId: "child", recordedWayBack: (id) => id === "child" ? ["fork"] : undefined })
  const project = createViewProjection()
  let box = "unsent words"
  const dispose = createRoot((disposeRoot) => {
    const [state, setState] = createSignal(project(session))
    session.onChange(() => { setState(project(session)) })
    createComposerSessionDrafts({
      sessionId: () => state().sessionId, chatSessionId: () => state().chatSessionId, created: () => false,
      finished: (id) => id === "child" && state().children.some((row) => row.id === "child"),
      inactive: session.places.drafts, read: () => ({ text: box }), write: (input) => { box = input.text }, commit() {}, send: async () => true, report() {},
    })
    return disposeRoot
  })
  try {
    await settle()
    assert.deepEqual([session.sessionId, session.rootSessionId, session.chatSessionId], ["child", "chat", undefined])
    assert.equal(box, "unsent words")
    catalog.resolve()
    await settle()
    assert.equal(session.chatSessionId, "fork")
    assert.equal(box, "")
    assert.deepEqual([...session.places.drafts], [["fork", { text: "unsent words", attachments: [] }]])
  } finally { catalog.resolve(); dispose(); session.dispose() }
})

test("a child whose owner another client deletes leaves no tab for that owner", async () => {
  const runtime = navigationConnection({ rows: ["chat", "fork"] })
  const session = createRuntimeSession({ connection: runtime.connection })
  try {
    await settle()
    await session.select("child")
    await settle()
    assert.deepEqual(session.places.ids(), ["chat"])
    runtime.deletedElsewhere("chat")
    await settle()
    assert.deepEqual(session.places.ids(), [])
  } finally { session.dispose() }
})

test("a fork deleted under the child that is open over it leaves the way back, also where the history entry still records it", async () => {
  for (const remove of [
    async (session: ReturnType<typeof createRuntimeSession>) => session.remove("fork"),
    async (_session: ReturnType<typeof createRuntimeSession>, runtime: ReturnType<typeof navigationConnection>) => runtime.deletedElsewhere("fork"),
  ]) {
    const runtime = navigationConnection({ rows: ["chat", "fork"] })
    let recorded: readonly string[] | undefined
    const session = createRuntimeSession({ connection: runtime.connection, recordedWayBack: () => recorded })
    const project = createViewProjection()
    const place = () => { const { sessionId, parentSessionId, chatSessionId } = project(session); return { sessionId, parentSessionId, chatSessionId } }
    const child = { sessionId: "child", parentSessionId: "chat", chatSessionId: "chat" }
    try {
      await openFromFork(session)
      await remove(session, runtime)
      await settle()
      assert.deepEqual(place(), child)
      assert.deepEqual(session.places.ids(), ["chat"])
      await session.select("nested", { label: "Nested agent", parentSessionId: "child" })
      await settle()
      // The entry that the browser's Back shows was written before the delete.
      recorded = ["fork"]
      await session.select("child")
      await settle()
      assert.deepEqual(place(), child)
      recorded = undefined
      await session.select("chat")
      assert.equal(session.opening, undefined)
    } finally { session.dispose() }
  }
})

test("closing a tab under an open child returns to the chat that the child is over, or goes to the next tab when that chat closed", async () => {
  for (const [closed, shown] of [["chat", "fork"], ["fork", "third"], ["third", "child"]] as const) {
    const runtime = navigationConnection({ rows: ["chat", "fork", "third"] })
    const session = createRuntimeSession({ connection: runtime.connection })
    try {
      await settle()
      await session.select("third")
      await openFromFork(session)
      assert.deepEqual(session.places.ids(), ["chat", "third", "fork"])
      await session.places.close(closed)
      assert.equal(session.sessionId, shown, `closing ${closed}`)
      assert.deepEqual(session.places.ids(), ["chat", "third", "fork"].filter((id) => id !== closed))
    } finally { session.dispose() }
  }
})

test("closing the tab of a child's owner before the catalog arrives keeps the child open over the fork", async () => {
  const catalog = Promise.withResolvers<void>()
  const runtime = navigationConnection({ rows: ["chat", "fork"], catalog: () => catalog.promise })
  const session = createRuntimeSession({ connection: runtime.connection, initialSessionId: "child", initialPlaces: ["chat", "fork"], recordedWayBack: (id) => id === "child" ? ["fork"] : undefined })
  try {
    await settle()
    await session.places.close("chat")
    assert.deepEqual([session.sessionId, session.places.ids()], ["child", ["fork"]])
    catalog.resolve()
    await settle()
    assert.deepEqual([session.sessionId, session.chatSessionId], ["child", "fork"])
  } finally { catalog.resolve(); session.dispose() }
})

test("a page that loads again on a child keeps the views it was opened from, by its history entry or its checkpoint, for that open alone", async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  const project = createViewProjection()
  const wayBack = () => { const { sessionId, parentSessionId } = project(headlessClient.session); return [sessionId, parentSessionId] }
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  const saved: InputReloadCheckpoint = { version: 1, scope: "headless", openedFrom: ["child", "fork"], composer: { sessionId: "nested", active: { text: "", attachments: [] }, drafts: {}, questions: {} } }
  try {
    // An editor's page has no history after a replacement, so its checkpoint carries the way back.
    for (const [entry, checkpoint] of [
      [{ flywheelSession: "nested", flywheelOpenedFrom: ["child", "fork"] }, undefined],
      [null, saved],
    ] as const) {
      headlessClient.history.state = entry
      headlessClient.setConnection(navigationConnection({ rows: ["chat", "fork"] }).connection)
      const handle = headlessClient.mountForTest({
        socket, capabilities: {}, ...(checkpoint === undefined ? { initialSessionId: "nested" } : {}),
        inputStorage: { load: async () => checkpoint, save: async () => {}, consume: async () => {} },
      })
      try {
        await settle()
        const { session } = headlessClient
        await waitForSelection(session, "nested")
        await settle()
        assert.deepEqual(wayBack(), ["nested", "child"])
        // The browser's Back shows the child's entry, whose way back the page then writes.
        headlessClient.history.state = { flywheelSession: "child" }
        await session.select("child")
        await settle()
        assert.deepEqual(wayBack(), ["child", "fork"])
        assert.deepEqual(headlessClient.history.state, { flywheelSession: "child", flywheelOpenedFrom: ["fork"] })
        await session.select("fork")
        headlessClient.history.state = null
        await session.select("nested")
        await settle()
        assert.deepEqual(wayBack(), ["nested", "child"], "the row's own parent")
        await session.select("child")
        await settle()
        assert.deepEqual(wayBack(), ["child", "chat"])
      } finally { handle.dispose() }
    }
  } finally {
    headlessClient.history.state = null
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else Reflect.deleteProperty(globalThis, "document")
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
