import assert from "node:assert/strict"
import { test } from "bun:test"
import { Layer } from "effect"
import { Socket } from "effect/socket"

import type { RuntimeConnection } from "../../src/protocol/client/runtime/connection.js"
import type { ComposerCheckpoint, InputReloadCheckpoint } from "../src/client/input/input-reload-checkpoint.js"
import { browserInputReloadStorage } from "../src/client/input/input-reload-storage.js"
import { exitDocument, waitUntil } from "../src/client/input/exit-document-fixture.js"
import { createComposerDrafts } from "../src/app/composer/drafts/composer-drafts.js"
import { navigationConnection } from "../src/client/session/navigation/session-navigation-fixture.js"
import { selectionConnection } from "../src/client/session/navigation/session-selection-fixture.js"
import { headlessClient } from "../src/session-host-loader-fixture.js"
import { memoryNavigation } from "../src/test-support/browser-history-fixture.js"
import { fakeBrowserStorage, memoryStorage } from "../src/test-support/browser-storage-fixture.js"
import { settle } from "../src/test-support/session-connection-fixture.js"
import { mountPerPlacement } from "./placement-client.js"

test("another project replaces the client only once the input of the one left is prepared and saved", async () => {
  const { elements, restore } = exitDocument()
  using _browser = fakeBrowserStorage()
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: memoryStorage() })
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  const file = { marker: "[File #1 a.txt]", name: "a.txt", mediaType: "text/plain", data: "YQ==" }
  let draft: ComposerCheckpoint = { sessionId: "cold-chat", active: { text: "before the page was hidden", attachments: [] }, drafts: {}, questions: {} }
  let choose: (changed: boolean) => void = () => {}
  let project = "left"
  let full = true
  let preparing = Promise.withResolvers<void>()
  try {
    headlessClient.setConnection(selectionConnection())
    const page = mountPerPlacement({
      capability: {
        select: ({ placementId }) => { project = placementId; choose(true) },
        snapshot: () => ({ deviceLabel: "Phone", selected: { runtimeId: "machine", placementId: project }, runtimes: [], pairing: { status: "idle" } }),
      },
      onSelectionChange: (listener) => { choose = listener; return () => {} },
    }, () => {
      const scope = project
      const storage = browserInputReloadStorage(scope)
      const save = async (value: InputReloadCheckpoint) => { if (full) throw new Error("full"); await storage.save(value) }
      return headlessClient.mountForTest({ surface: "phone", inputScope: scope, inputStorage: { ...storage, save }, socket, capabilities: {} })
    }, { navigation: memoryNavigation().navigation, shownChat: () => undefined })
    try {
      const before = headlessClient.session
      await waitUntil(() => headlessClient.session !== before && headlessClient.session.sessionId !== undefined)
      headlessClient.onComposer({ capture: () => draft, settled: () => preparing.promise })
      dispatchEvent(new Event("pagehide"))
      draft = { ...draft, active: { text: "unsent", attachments: [] } }
      const left = page.handle
      const open = (placementId: string) => page.openAddress({ selection: { runtimeId: "machine", placementId }, sessionId: "cold-chat", attention: false })
      open("chosen")
      await settle()
      assert.equal(page.handle, left, "the client stays while a file is still prepared")
      draft = { ...draft, active: { text: "unsent", attachments: [file] } }
      preparing.resolve()
      await waitUntil(() => elements.some(node => node.textContent.includes("Your unsent input is still here")))
      assert.deepEqual([page.handle === left, project], [true, "left"], "a refused save keeps the client and its input")
      full = false
      preparing = Promise.withResolvers()
      open("superseded")
      open("chosen")
      preparing.resolve()
      await waitUntil(() => project !== "left")
      assert.equal(project, "chosen", "the latest choice decides")
      assert.deepEqual((await browserInputReloadStorage("left").load())?.composer, draft)
      assert.equal((await browserInputReloadStorage("chosen").load())?.composer, undefined)
    } finally { page.handle.dispose() }
  } finally { restore() }
})

test("a project that ends without a choice of the person keeps the draft as it stands", async () => {
  const { restore } = exitDocument()
  using _browser = fakeBrowserStorage()
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: memoryStorage() })
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  let draft = { sessionId: "cold-chat", active: { text: "before the page was hidden", attachments: [] }, drafts: {}, questions: {} }
  let end: (changed: boolean) => void = () => {}
  let project = "left"
  try {
    headlessClient.setConnection(selectionConnection())
    const page = mountPerPlacement({
      capability: { select: () => {}, snapshot: () => ({ deviceLabel: "Phone", selected: undefined, runtimes: [], pairing: { status: "idle" } }) },
      onSelectionChange: (listener) => { end = listener; return () => {} },
    }, () => headlessClient.mountForTest({ surface: "phone", inputScope: project, inputStorage: browserInputReloadStorage(project), socket, capabilities: {} }),
    { navigation: memoryNavigation().navigation, shownChat: () => undefined })
    try {
      const before = headlessClient.session
      await waitUntil(() => headlessClient.session !== before && headlessClient.session.sessionId !== undefined)
      headlessClient.onComposer({ capture: () => draft, settled: async () => {} })
      dispatchEvent(new Event("pagehide"))
      draft = { ...draft, active: { text: "unsent", attachments: [] } }
      project = "none"
      end(true)
      assert.deepEqual((await browserInputReloadStorage("left").load())?.composer, draft)
    } finally { page.handle.dispose() }
  } finally { restore() }
})

/** What the test sets and reads of the connection to the sleeping machine. */
interface Link { state: RuntimeConnection["state"]; closed: boolean }

/** The phone on one project whose machine sleeps, with a first message that waits for its chat to open. */
async function sleepingProject() {
  const { elements, restore } = exitDocument()
  const browser = fakeBrowserStorage()
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: memoryStorage() })
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  const opened = Promise.withResolvers<void>()
  const runtime = navigationConnection({ rows: [], open: () => opened.promise })
  const link: Link = { state: "recovering", closed: false }
  const saving = { gate: Promise.resolve(), started: 0 }
  const closedAtChoice: boolean[] = []
  let choose: (changed: boolean) => void = () => {}
  let project = "left"
  headlessClient.setConnection({ ...runtime.connection, get state() { return link.state }, close: async () => { link.closed = true } })
  const page = mountPerPlacement({
    capability: {
      select: ({ placementId }) => { closedAtChoice.push(link.closed); project = placementId; choose(true) },
      snapshot: () => ({ deviceLabel: "Phone", selected: { runtimeId: "machine", placementId: project }, runtimes: [], pairing: { status: "idle" } }),
    },
    onSelectionChange: (listener) => { choose = listener; return () => {} },
  }, () => {
    const scope = project
    const storage = browserInputReloadStorage(scope)
    const save = async (value: InputReloadCheckpoint) => { saving.started++; await saving.gate; await storage.save(value) }
    return headlessClient.mountForTest({ surface: "phone", inputScope: scope, inputStorage: { ...storage, save }, socket, capabilities: {} })
  }, { navigation: memoryNavigation().navigation, shownChat: () => undefined })
  const mounted = async () => {
    const before = headlessClient.session
    await waitUntil(() => headlessClient.session !== before)
    return headlessClient.session
  }
  const session = await mounted()
  const box: ComposerCheckpoint["active"] = { text: "", attachments: [] }
  headlessClient.onComposer({ capture: () => ({ sessionId: session.sessionId, active: { ...box }, drafts: {}, questions: {} }), settled: async () => {} })
  return {
    elements, link, saving, opened, session, box, closedAtChoice, mounted,
    project: () => project,
    sends: () => runtime.dispatched.filter(command => command.type === "session.send"),
    /** Sends `text` with `file` as a first message, which waits for the chat. */
    async send(text: string, file: ComposerCheckpoint["active"]["attachments"][number]) {
      session.send(`${text}\n${file.marker}`, [file]).catch(() => {})
      await waitUntil(() => runtime.dispatched.some(command => command.type === "chat.open"))
    },
    choose: (placementId: string) => page.openAddress({ selection: { runtimeId: "machine", placementId }, sessionId: "", attention: false }),
    stored: () => browserInputReloadStorage("left").load(),
    end() { page.handle.dispose(); browser[Symbol.dispose](); restore() },
  }
}

const first = { marker: "[File #1 a.txt]", name: "a.txt", mediaType: "text/plain", data: "YQ==" }
const second = { marker: "[File #1 b.txt]", name: "b.txt", mediaType: "text/plain", data: "Yg==" }
const third = { marker: "[File #1 c.txt]", name: "c.txt", mediaType: "text/plain", data: "Yw==" }

for (const typed of [false, true]) test(`first messages that wait on a sleeping machine are the new chat's draft on the return${typed ? ", ahead of what was typed after them" : ""}`, async () => {
  const left = await sleepingProject()
  try {
    await left.send("first words", first)
    if (typed) {
      await left.send("then these", second)
      Object.assign(left.box, { text: "typed after", attachments: [third] })
    }
    headlessClient.setConnection(selectionConnection())
    const chosen = left.mounted()
    left.choose("chosen")
    await chosen
    assert.equal(left.project(), "chosen")
    assert.deepEqual(left.closedAtChoice, [true], "nothing can go out once the messages are a draft")
    const awake = navigationConnection({ rows: ["chat"] })
    headlessClient.setConnection(awake.connection)
    const returning = left.mounted()
    left.choose("left")
    const session = await returning
    await waitUntil(() => session.workspace.projectRoot !== undefined)
    assert.equal(session.sessionId, undefined, "the new chat shows, not the newest one")
    const saved = headlessClient.inputCheckpoint
    assert.ok(saved)
    assert.deepEqual(createComposerDrafts(session.workspace.drafts.inactive, session.sessionId).adopt(saved), typed
      ? { text: "first words\nthen these\ntyped after", attachments: [first, { ...second, marker: "[File #2 b.txt]" }, { ...third, marker: "[File #3 c.txt]" }] }
      : { text: "first words", attachments: [first] })
    assert.deepEqual([...left.sends(), ...awake.dispatched.filter(command => command.type === "session.send")], [])
  } finally { left.end() }
})

test("a first message whose chat opens while the person leaves goes out once and is no draft", async () => {
  const left = await sleepingProject()
  const save = Promise.withResolvers<void>()
  try {
    await left.send("first words", first)
    left.saving.gate = save.promise
    left.choose("chosen")
    await waitUntil(() => left.saving.started === 1)
    left.opened.resolve()
    await waitUntil(() => left.sends().length === 1)
    save.resolve()
    await waitUntil(() => left.project() === "chosen")
    const saved = await left.stored()
    assert.deepEqual([saved?.composer?.sessionId, saved?.composer?.active, saved?.composer?.newChat], [left.session.sessionId, { text: "", attachments: [] }, undefined])
    assert.equal(left.sends().length, 1)
  } finally { left.end() }
})

test("a machine that wakes while the person leaves keeps the client, and the first message leaves no saved draft", async () => {
  const left = await sleepingProject()
  const save = Promise.withResolvers<void>()
  try {
    await left.send("first words", first)
    left.saving.gate = save.promise
    left.choose("chosen")
    await waitUntil(() => left.saving.started === 1)
    left.link.state = "connected"
    save.resolve()
    await waitUntil(() => left.elements.some(node => node.textContent.includes("Wait for the new session to open")))
    assert.equal(left.project(), "left")
    await settle()
    assert.equal(await left.stored(), undefined)
    left.opened.resolve()
    await waitUntil(() => left.sends().length === 1)
  } finally { left.end() }
})
