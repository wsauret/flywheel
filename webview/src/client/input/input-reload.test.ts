import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { createInputReload } from "./input-reload.js"
import { browserInputReloadStorage, editorInputReloadStorage } from "./input-reload-storage.js"
import { fakeBrowserStorage, memoryStorage } from "../../test-support/browser-storage-fixture.js"
import type { InputReloadCheckpoint } from "./input-reload-checkpoint.js"
import { headlessClient } from "../../session-host-loader-fixture.js"
import { selectionConnection } from "../session/navigation/session-selection-fixture.js"
import { navigationConnection } from "../session/navigation/session-navigation-fixture.js"
import { residentConnection } from "../session/residents/resident-connection-fixture.js"
import { runtimeDispatch } from "../../../../tests/helpers/runtime-dispatch.js"
import { createComposerDrafts } from "../../app/composer/drafts/composer-drafts.js"
import { Layer } from "effect"
import { Socket } from "effect/socket"
import { createInputFocus } from "./input-reload-dom.js"
import { exitDocument, waitUntil } from "./exit-document-fixture.js"

test("semantic focus survives an involuntary blur and follows explicit focus changes", () => {
  class Field extends EventTarget {
    dataset: DOMStringMap = {}
    selectionStart = 3
    selectionEnd = 9
    selectionDirection = "backward"
    scrollTop = 12
    scrollLeft = 4
  }
  const names = ["HTMLElement", "HTMLTextAreaElement", "HTMLInputElement"] as const
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: Field })
  const document = Object.assign(new EventTarget(), { activeElement: new Field() })
  const composer = new Field()
  composer.dataset.inputFocus = "composer:chat"
  const search = new Field()
  search.dataset.inputFocus = "search"
  class Root extends Field {
    ownerDocument = document
    contains = (element: unknown) => element === composer || element === search
  }
  // The page's HTMLElement is Field here, so the stand-in root is one; the
  // check carries that to the type.
  const root = new Root()
  if (!(root instanceof HTMLElement)) throw new TypeError("the stand-in root is not the page's HTMLElement")
  const focus = createInputFocus(root, undefined)
  const enter = (field: Field) => {
    document.activeElement = field
    document.dispatchEvent(new Event("focusin"))
  }
  const blur = (field: Field) => {
    document.activeElement = new Field()
    const event = new Event("focusout")
    Object.defineProperties(event, { target: { value: field }, relatedTarget: { value: null } })
    root.dispatchEvent(event)
  }
  try {
    enter(composer)
    blur(composer)
    expect(focus.capture()).toEqual({ key: "composer:chat", start: 3, end: 9, direction: "backward", scrollTop: 12, scrollLeft: 4 })
    enter(search)
    expect(focus.capture()?.key).toBe("search")
    blur(search)
    expect(focus.capture()?.key).toBe("search")
    enter(new Field())
    expect(focus.capture()).toBeUndefined()
    enter(composer)
    const escape = new Event("keydown")
    Object.defineProperty(escape, "key", { value: "Escape" })
    root.dispatchEvent(escape)
    blur(composer)
    expect(focus.capture()).toBeUndefined()
  } finally {
    focus.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("another mismatch before Composer mounts carries its unadopted input checkpoint and its way back forward, and the handed waiting message goes out again on the first lane", async () => {
  const names = ["document", "sessionStorage", "HTMLElement"] as const
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } })
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Object })
  const waiting = [{ sessionId: "cold-chat", id: "submission-1", input: { text: "lost with the lane", submissionIds: ["submission-1"] }, timestamp: 5 }]
  let saved: InputReloadCheckpoint = { version: 1, scope: "headless", openedFrom: ["fork"], composer: { sessionId: "cold-chat", active: { text: "not adopted yet", attachments: [] }, drafts: {}, questions: {} }, outbox: waiting }
  let consumed = 0
  const committed = deferred()
  const connection = selectionConnection()
  headlessClient.setConnection(connection)
  const client = headlessClient.mountForTest({
    inputStorage: { load: async () => saved, save: async (value) => { saved = value }, consume: async () => { consumed++ } },
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    capabilities: { replacement: { prepare: async () => {}, commit: async () => { committed.resolve() } } },
  })
  try {
    await Promise.resolve()
    headlessClient.mismatch()
    await committed.promise
    assert.equal(saved.composer?.active.text, "not adopted yet")
    assert.deepEqual(saved.openedFrom, ["fork"])
    // The first lane sent the waiting message again under its identity, so
    // the runtime answered it and nothing waits for the next page.
    assert.deepEqual(connection.dispatched.filter((command) => command.type === "session.send"), [{ type: "session.send", sessionId: "cold-chat", input: waiting[0]!.input }])
    assert.equal(saved.outbox, undefined)
    assert.equal(consumed, 0)
  } finally {
    client.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("a message the runtime has not answered when the page is replaced goes to the next page", async () => {
  const names = ["document", "sessionStorage", "HTMLElement"] as const
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } })
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Object })
  const waiting = [{ sessionId: "cold-chat", id: "submission-1", input: { text: "never answered", submissionIds: ["submission-1"] }, timestamp: 5 }]
  let saved: InputReloadCheckpoint = { version: 1, scope: "headless", outbox: waiting }
  const committed = deferred()
  const connection = selectionConnection()
  // The runtime never answers the send, as when the page is replaced
  // before the lane carries the answer back.
  const dispatch: typeof connection.dispatch = (command) => command.type === "session.send" ? new Promise<never>(() => {}) : connection.dispatch(command)
  headlessClient.setConnection({ ...connection, dispatch })
  const client = headlessClient.mountForTest({
    inputStorage: { load: async () => saved, save: async (value) => { saved = value }, consume: async () => {} },
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    capabilities: { replacement: { prepare: async () => {}, commit: async () => { committed.resolve() } } },
  })
  try {
    await Promise.resolve()
    headlessClient.mismatch()
    await committed.promise
    assert.deepEqual(saved.outbox, waiting)
  } finally {
    client.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("Exit refuses a first send while its chat is opening and keeps its files", async () => {
  const { elements, restore } = exitDocument()
  const gate = Promise.withResolvers<void>()
  const runtime = navigationConnection({ rows: [], open: () => gate.promise })
  headlessClient.setConnection(runtime.connection)
  const handle = headlessClient.mountForTest({
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {},
  })
  try {
    await Promise.resolve()
    const session = headlessClient.session
    const file = { marker: "[File #1 a.txt]", name: "a.txt", mediaType: "text/plain", data: "YQ==" }
    const send = session.send(file.marker, [file])
    await waitUntil(() => runtime.dispatched.some(command => command.type === "chat.open"))
    await headlessClient.leaveProject(() => assert.fail("another project replaced the client"))
    headlessClient.exit()
    await waitUntil(() => elements.some(node => node.textContent.length > 0))
    assert.ok(elements.some(node => node.textContent.includes("could not exit")))
    assert.equal(elements.some(node => node.textContent === "Reopen Flywheel"), false)
    gate.resolve()
    await send
    const sends = runtime.dispatched.filter(command => command.type === "session.send")
    assert.equal(sends.length, 1)
    const input = sends[0]?.input
    assert.deepEqual(typeof input === "string" ? undefined : input?.attachments, [file])
  } finally { gate.resolve(); handle.dispose(); restore() }
})

test("the draft of a session that the page no longer keeps survives reconnect, return, Exit and Reopen", async () => {
  const { elements, restore } = exitDocument()
  const rows = Array.from({ length: 9 }, (_, index) => `chat-${index}`)
  const runtime = navigationConnection({ rows, tail: () => ({ blocks: [], hasBefore: false }) })
  headlessClient.setConnection(runtime.connection)
  const handle = headlessClient.mountForTest({
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {},
  })
  try {
    await Promise.resolve()
    const first = headlessClient.session
    await waitUntil(() => first.sessionId === "chat-0")
    const drafts = createComposerDrafts(first.workspace.drafts.inactive, first.sessionId)
    const draft = { text: "keep", attachments: [{ marker: "[File #1 a.txt]", name: "a.txt", mediaType: "text/plain", data: "YQ==" }] }
    const empty = { text: "", attachments: [] }
    headlessClient.onComposer({ capture: () => ({ ...drafts.capture(), active: empty, questions: {} }), settled: async () => {} })
    for (const id of rows.slice(1)) {
      await first.select(id)
      drafts.move(id, id === "chat-1" ? draft : empty, false)
    }
    assert.deepEqual(drafts.capture().drafts["chat-0"], draft)
    runtime.reattach()
    await first.select("chat-8")
    assert.deepEqual(drafts.capture().drafts["chat-0"], draft)
    await first.select("chat-0")
    assert.deepEqual(drafts.move("chat-0", empty, false), draft)
    await first.select("chat-8")
    drafts.move("chat-8", draft, false)
    headlessClient.exit()
    await waitUntil(() => elements.some(node => node.textContent === "Reopen Flywheel"))
    elements.find(node => node.textContent === "Reopen Flywheel")?.dispatchEvent(new Event("click"))
    const reopened = headlessClient.session
    await waitUntil(() => reopened.sessionId === "chat-8")
    const restored = createComposerDrafts(reopened.workspace.drafts.inactive, reopened.sessionId)
    const saved = headlessClient.inputCheckpoint
    assert.ok(saved)
    assert.deepEqual(restored.adopt(saved), empty)
    await reopened.select("chat-0")
    assert.deepEqual(restored.move("chat-0", empty, false), draft)
  } finally { handle.dispose(); restore() }
})

test("a project switch keeps drafts and resends queued input without overriding New, Search or a row action", async () => {
  const { restore } = exitDocument()
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  const account = {
    projectId: "project", machineId: "machine", machineName: "Machine",
    connect: async () => {}, open: async () => {}, forget: async () => "removed" as const,
  }
  const draft = { sessionId: "cold-chat", active: { text: "only here", attachments: [] }, drafts: {}, questions: {} }
  const waiting = { sessionId: "cold-chat", id: "pending", input: { text: "waiting", submissionIds: ["pending"] }, timestamp: 1 }
  try {
    for (const target of [{ kind: "new" }, { kind: "search", query: "term" }, { kind: "session", sessionId: "cold-chat", action: "markUnread" }] as const) {
      const connection = selectionConnection()
      headlessClient.setConnection(connection)
      let saved: InputReloadCheckpoint | undefined
      const handle = headlessClient.mountForTest({
        socket, capabilities: { account }, initialAccountTarget: target,
        inputStorage: {
          load: async () => ({ version: 1, scope: "headless", composer: draft, outbox: [waiting] }),
          save: async value => { saved = value }, consume: async () => {},
        },
      })
      try {
        await Promise.resolve()
        const session = headlessClient.session
        await waitUntil(() => !!session.workspace.projectRoot)
        assert.equal(session.sessionId, undefined)
        assert.deepEqual(connection.detailReads, [])
        assert.deepEqual(connection.dispatched.filter(command => command.type === "session.send"), [{ type: "session.send", sessionId: "cold-chat", input: waiting.input }])
        const drafts = createComposerDrafts(session.workspace.drafts.inactive, session.sessionId)
        const checkpoint = headlessClient.inputCheckpoint
        assert.ok(checkpoint)
        assert.equal(drafts.adopt(checkpoint), undefined)
        headlessClient.onComposer({ capture: () => ({ ...drafts.capture(), active: { text: "next", attachments: [] }, questions: {} }), settled: async () => {} })
        let atLeave: InputReloadCheckpoint | undefined
        await headlessClient.leaveProject(() => { atLeave = saved })
        assert.equal(atLeave?.composer?.drafts["cold-chat"]?.text, "only here")
        assert.equal(atLeave?.composer?.active.text, "next")
      } finally { handle.dispose() }
    }
  } finally { restore() }
})

test("Exit keeps the live mount on save failure, then detaches once and reopens with the waiting input and reading place", async () => {
  const { elements, restore } = exitDocument()
  const connection = selectionConnection()
  const waiting = { sessionId: "cold-chat", id: "pending", input: { text: "waiting", submissionIds: ["pending"] }, timestamp: 1 }
  const draft = { text: "other chat", attachments: [] }
  let saved: InputReloadCheckpoint = { version: 1, scope: "headless", composer: { sessionId: "cold-chat", active: { text: "", attachments: [] }, drafts: { other: draft }, questions: {} }, outbox: [waiting] }
  let closes = 0
  let refuse = true
  const dispatch: typeof connection.dispatch = command => command.type === "session.send" ? new Promise<never>(() => {}) : connection.dispatch(command)
  headlessClient.setConnection({ ...connection, dispatch, close: async () => { closes++ } })
  const handle = headlessClient.mountForTest({
    inputStorage: { load: async () => saved, save: async value => { if (refuse) throw new Error("full"); saved = value }, consume: async () => {} },
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    capabilities: {},
  })
  try {
    await Promise.resolve()
    const first = headlessClient.session
    await waitUntil(() => first.sessionId === "cold-chat")
    headlessClient.exit()
    await waitUntil(() => elements.some(node => node.textContent.includes("could not exit")))
    assert.equal(closes, 0)
    refuse = false
    headlessClient.exit()
    headlessClient.exit()
    await waitUntil(() => closes === 1)
    assert.equal(saved.reading?.sessionId, "cold-chat")
    assert.deepEqual(saved.composer?.drafts.other, draft)
    assert.deepEqual(saved.outbox, [waiting])
    handle.command({ type: "ensureConnected" })
    assert.equal(headlessClient.session, first)
    const reopen = elements.find(node => node.textContent === "Reopen Flywheel")
    assert.ok(reopen)
    reopen.dispatchEvent(new Event("click"))
    reopen.dispatchEvent(new Event("click"))
    await waitUntil(() => headlessClient.session !== first && headlessClient.session.sessionId === "cold-chat")
    assert.deepEqual(headlessClient.session.workspace.unsent(), [waiting])
    handle.dispose()
    assert.equal(closes, 2)
  } finally {
    handle.dispose()
    restore()
  }
})

test("browser departure hands the draft to this project only without replacing its queued messages", async () => {
  const { restore } = exitDocument()
  using _browser = fakeBrowserStorage()
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: memoryStorage() })
  const storage = browserInputReloadStorage("project")
  const waiting = { sessionId: "cold-chat", id: "pending", input: { text: "waiting", submissionIds: ["pending"] }, timestamp: 1 }
  const draft = { sessionId: "cold-chat", active: { text: "last edit", attachments: [] }, drafts: {}, questions: {} }
  const connection = selectionConnection()
  headlessClient.setConnection({ ...connection, dispatch: command => command.type === "session.send" ? new Promise<never>(() => {}) : connection.dispatch(command) })
  const socket = Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
  try {
    await storage.save({ version: 1, scope: "project", outbox: [waiting] })
    const previous = headlessClient.session
    const page = headlessClient.mountForTest({ surface: "web", inputScope: "project", inputStorage: storage, socket, capabilities: { releaseOnPageHide: true } })
    try {
      await waitUntil(() => headlessClient.session !== previous && headlessClient.session.sessionId === "cold-chat")
      let captures = 0
      headlessClient.onComposer({ capture: () => { captures++; return draft }, settled: async () => {} })
      assert.equal(captures, 0)
      dispatchEvent(new Event("beforeunload"))
      assert.equal(captures, 1)
      dispatchEvent(new Event("pagehide"))
      assert.equal(captures, 1)
      assert.equal((await browserInputReloadStorage("other").load())?.composer, undefined)
      const next = await browserInputReloadStorage("project").load()
      assert.deepEqual(next?.composer, draft)
      assert.deepEqual(next?.outbox, [waiting])
    } finally { page.dispose() }
  } finally { restore() }
})

test("a message on its way survives every way the page goes away, not only a reload for a newer client", async () => {
  // A person's reload, a tab closed and opened again, and a page the browser
  // discards run no code the page can rely on, so the store must already
  // hold what waits. The store here keeps one record per tab, as the
  // browser's does: a save replaces it and a consume removes it.
  const names = ["document", "sessionStorage", "HTMLElement"] as const
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } })
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Object })
  const handed = { sessionId: "cold-chat", id: "submission-1", input: { text: "handed over", submissionIds: ["submission-1"] }, timestamp: 5 }
  let stored: InputReloadCheckpoint | undefined = { version: 1, scope: "headless", reading: { sessionId: "cold-chat", following: true, open: [] }, outbox: [handed] }
  const storage = { load: async () => stored, save: async (value: InputReloadCheckpoint) => { stored = value }, consume: async () => { stored = undefined } }
  const connection = selectionConnection()
  // The runtime never answers a send, as while the connection is silent.
  const sends: unknown[] = []
  const dispatch: typeof connection.dispatch = (command) => {
    if (command.type !== "session.send") return connection.dispatch(command)
    sends.push(command.input)
    return new Promise<never>(() => {})
  }
  headlessClient.setConnection({ ...connection, dispatch })
  let page = headlessClient.mountForTest({ inputStorage: storage, socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {} })
  try {
    await waitUntil(() => headlessClient.session?.sessionId === "cold-chat" && sends.length === 1)
    await headlessClient.session.send("typed on this page")
    // Adoption drops the place it restored, but keeps every message that
    // still waits: the handed one and the one sent here.
    await waitUntil(() => stored?.outbox?.length === 2)
    assert.deepEqual(stored?.outbox?.map((entry) => entry.input.text), ["handed over", "typed on this page"])
    assert.equal(stored?.reading, undefined)
    // The person reloads: no replacement ran. The next page shows both
    // queued and sends them again in order, the second once the first
    // settles, and the store keeps both while they wait.
    page.dispose()
    sends.length = 0
    const earlier = headlessClient.session
    page = headlessClient.mountForTest({ inputStorage: storage, socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {} })
    await waitUntil(() => headlessClient.session !== earlier && headlessClient.session.sessionId === "cold-chat" && sends.length === 1)
    assert.deepEqual(sends, [handed.input])
    assert.deepEqual(headlessClient.session.localSubmissions.map((entry) => entry.input.text), ["handed over", "typed on this page"])
    assert.deepEqual(stored?.outbox?.map((entry) => entry.input.text), ["handed over", "typed on this page"])
  } finally {
    page.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("the store holds nothing once nothing waits", async () => {
  const names = ["document", "sessionStorage", "HTMLElement"] as const
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } })
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Object })
  let stored: InputReloadCheckpoint | undefined
  let writes = 0
  const storage = { load: async () => stored, save: async (value: InputReloadCheckpoint) => { stored = value; writes++ }, consume: async () => { stored = undefined; writes++ } }
  const connection = selectionConnection()
  headlessClient.setConnection(connection)
  const earlier = headlessClient.session
  const page = headlessClient.mountForTest({ inputStorage: storage, socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {} })
  try {
    await waitUntil(() => headlessClient.session !== earlier && headlessClient.session.sessionId === "cold-chat")
    await headlessClient.session.send("answered at once")
    await waitUntil(() => stored === undefined && writes === 2)
    // A page with nothing waiting writes nothing more as the session changes.
    connection.publishCatalog()
    await Promise.resolve()
    assert.equal(writes, 2)
  } finally {
    page.dispose()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test("the store drops a message that the runtime shows back in a session the page has left", async () => {
  const { restore } = exitDocument()
  let stored: InputReloadCheckpoint | undefined
  const runtime = residentConnection(2)
  headlessClient.setConnection({ ...runtime.connection, dispatch: runtimeDispatch({ "session.send": () => new Promise<never>(() => {}) }, runtime.connection.dispatch) })
  const page = headlessClient.mountForTest({
    inputStorage: { load: async () => stored, save: async (value) => { stored = value }, consume: async () => { stored = undefined } },
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)), capabilities: {},
  })
  try {
    await Promise.resolve()
    const { session } = headlessClient
    await waitUntil(() => session.sessionId === "chat-0")
    void session.send("on its way")
    await waitUntil(() => stored?.outbox?.length === 1)
    await session.select("chat-1")
    await settle()
    const id = stored?.outbox?.[0]?.id
    assert.ok(id)
    runtime.append("chat-0", { kind: "userMessage", id: "row", content: "on its way", timestamp: 0, pending: false, injected: false, submissionIds: [id] })
    await settle()
    assert.equal(stored, undefined)
  } finally { page.dispose(); restore() }
})

test("unknown or malformed stored input remains opaque and saved until successful adoption", async () => {
  let state: unknown
  let writes = 0
  const storage = editorInputReloadStorage({
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: native editor state returns opaque persisted bytes
    getState: () => state,
    setState: (value) => { state = value; writes++ },
  }, "project")
  for (const unreadable of [null, { version: 99, scope: "project" }, { version: 1, scope: "project", composer: { active: "broken" } }]) {
    state = unreadable
    await assert.rejects(storage.load())
    assert.equal(state, unreadable)
    assert.equal(writes, 0)
  }
  await storage.save({ version: 1, scope: "project", composer: { active: { text: "saved", attachments: [] }, drafts: {}, questions: {} } })
  assert.equal((await storage.load())?.composer?.active.text, "saved")
  assert.equal(writes, 1)
  await storage.consume()
  assert.equal(await storage.load(), undefined)
  // v0.1.7 also saved the order of the page's open tabs.
  const saved = { version: 1 as const, scope: "project", composer: { sessionId: "first", active: { text: "words", attachments: [] }, drafts: {}, questions: {} } }
  const older = { ...saved, places: ["second", "first"] }
  await storage.save(older)
  assert.deepEqual(await storage.load(), saved)
})

test("a checkpoint keeps the messages that wait", async () => {
  // The editor keeps opaque bytes.
  let bytes = ""
  const storage = editorInputReloadStorage({
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: native editor state returns opaque persisted bytes
    getState: () => JSON.parse(bytes),
    setState: (value) => { bytes = JSON.stringify(value) },
  }, "project")
  const outbox = [{ sessionId: "chat", id: "submission-1", input: { text: "words [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }], submissionIds: ["submission-1"] }, timestamp: 3 }]
  await storage.save({ version: 1, scope: "project", outbox })
  assert.deepEqual((await storage.load())?.outbox, outbox)
})

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

test("replacement prepares before capture, saves the latest accepted revision, and holds only at commit", async () => {
  const preparation = deferred()
  const attachment = deferred()
  const writing = deferred()
  const commit = deferred()
  let text = "first"
  let held = false
  let captures = 0
  const saved: InputReloadCheckpoint[] = []
  const reload = createInputReload({
    prepare: () => preparation.promise,
    settled: () => attachment.promise,
    capture: () => { captures++; return { version: 1, scope: text } },
    save: async (value) => { saved.push(value); if (saved.length === 1) await writing.promise },
    hold: () => { held = true; return () => { held = false } },
    commit: () => commit.promise,
    report: () => {},
  })
  const work = reload.replace()
  expect(captures).toBe(0)
  text = "during preparation"
  preparation.resolve()
  await Promise.resolve()
  expect(captures).toBe(0)
  attachment.resolve()
  for (let i = 0; i < 8; i++) await Promise.resolve()
  expect(saved[0]?.scope).toBe("during preparation")
  expect(held).toBe(false)
  text = "during save"
  writing.resolve()
  for (let i = 0; i < 8; i++) await Promise.resolve()
  expect(saved.at(-1)?.scope).toBe("during save")
  expect(held).toBe(true)
  commit.resolve()
  await work
  expect(held).toBe(true)
})

test("Back during a project switch save cancels departure without holding the draft", async () => {
  const controller = new AbortController()
  const events: string[] = []
  const reload = createInputReload({
    prepare: async () => {},
    settled: async () => {},
    capture: () => ({ version: 1, scope: "project" }),
    save: async () => { events.push("save"); controller.abort() },
    hold: () => { events.push("hold"); return () => {} },
    commit: async () => {},
    report: () => { events.push("failure") },
  })
  await reload.replace(() => events.push("open"), controller.signal)
  expect(events).toEqual(["save"])
  expect(reload.replacing).toBe(false)
})
test("a bundle refusal during Exit still replaces the client if Exit fails", async () => {
  const events: string[] = []
  let saves = 0
  const reload = createInputReload({
    prepare: async () => { events.push("prepare") },
    settled: async () => {},
    capture: () => ({ version: 1, scope: "project" }),
    save: async () => { if (++saves === 1) throw new Error("save failed") },
    hold: () => () => {},
    commit: async () => { events.push("commit") },
    report: () => { events.push("failure") },
  })
  const exit = () => { events.push("exit") }
  await Promise.all([reload.replace(exit), reload.replace(exit), reload.replace()])
  expect(events).toEqual(["failure", "prepare", "commit"])
})

test("save or commit refusal retains owners and releases the commit hold", async () => {
  for (const failure of ["prepare", "save", "commit"]) {
    let held = false
    const errors: string[] = []
    const fail = () => { throw new Error("secret input must not enter the report") }
    const reload = createInputReload({
      prepare: async () => { if (failure === "prepare") fail() },
      settled: async () => {},
      capture: () => ({ version: 1, scope: "project" }),
      save: async () => { if (failure === "save") fail() },
      hold: () => { held = true; return () => { held = false } },
      commit: async () => { if (failure === "commit") fail() },
      report: (message) => errors.push(message),
    })
    await reload.replace()
    expect(held).toBe(false)
    expect(errors).toEqual(["Flywheel could not replace this client. Your unsent input is still here."])
  }
})

const settle = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve() }

test("a refused page whose replacement failed loads the current client when the person returns to it", async () => {
  const { elements, restore } = exitDocument()
  headlessClient.setConnection({ ...selectionConnection(), resume: () => {} })
  let offline = true
  let commits = 0
  const page = headlessClient.mountForTest({
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    capabilities: { replacement: { prepare: async () => { if (offline) throw new Error("offline") }, commit: async () => { commits++ } } },
  })
  const notices = () => elements.filter((node) => node.textContent.includes("could not replace") && node.shown)
  try {
    await Promise.resolve()
    Object.assign(document, { visibilityState: "visible" })
    headlessClient.mismatch()
    await settle()
    expect(notices()).toHaveLength(1)
    offline = false
    document.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(commits).toBe(1)
    expect(notices()).toHaveLength(0)
  } finally { page.dispose(); restore() }
})
