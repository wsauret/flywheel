import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, test, mock } from "bun:test"
import type { HostMessage, ViewMessage } from "../../../src/protocol/client/host/editor-host.js"
import type { ClientSummary } from "../../../src/protocol/client/host/host-contract.js"
import { createInputReload } from "../../../webview/src/client/input/input-reload.js"
import { editorInputReloadStorage } from "../../../webview/src/client/input/input-reload-storage.js"
import type { ComposerCheckpoint } from "../../../webview/src/client/input/input-reload-checkpoint.js"
import type { FrontendQuestionBlock } from "../../../webview/src/client/questions/question-answer.js"

interface TestComposer {
  type(text: string): void
  text(): string
  attach(name: string): Promise<void>
  remove(name: string): void
  attachmentCount(): number
  clickQuestion(label: string): void
  typeQuestion(label: string, text: string): void
  capture(): ComposerCheckpoint
  adopt(checkpoint: ComposerCheckpoint): void
  settle(): Promise<void>
  dispose(): void
  readonly sent: readonly unknown[]
  readonly questionAnswers: readonly unknown[]
}
// The browser fixture compiles under its own JSX project, not the editor host's.
const browserFixture = new URL("../../../webview/src/app/composer/composer-submission-loader-fixture.ts", import.meta.url).href
const { mountComposerSubmission }: { mountComposerSubmission(options?: { question: FrontendQuestionBlock }): TestComposer } = await import(browserFixture)

/** The commands this editor carries, which the host tells its client at mount. */
const HOST_COMMANDS = ["flywheel.focusChat"]
const IDENTITY = "ab".repeat(32)
const sidebars: ReturnType<typeof panel>[] = []
/** What a status page posts when a person chooses an action. */
type PageMessage = { readonly type: "pageAction"; readonly id: string }
const clipboardWrites: string[] = []

/** The editor window's focus, which the mocked `window.state` reports. */
const editorWindow = { focused: true, listeners: new Set<() => void>() }
function focusWindow(focused: boolean) {
  editorWindow.focused = focused
  for (const listener of editorWindow.listeners) listener()
}

/** The chat view, which VS Code tells of each visibility change. */
function panel() {
  const messages: HostMessage[] = []
  const disposed = new Set<() => void>()
  const visibility = new Set<() => void>()
  let visible = true
  let receive: ((message: ViewMessage | PageMessage) => void) | undefined
  return {
    messages,
    send(message: ViewMessage | PageMessage) { receive?.(message) },
    dispose() { for (const listener of disposed) listener(); disposed.clear() },
    get visible() { return visible },
    setVisible(next: boolean) { visible = next; for (const listener of visibility) listener() },
    onDidChangeVisibility(listener: () => void) { visibility.add(listener); return { dispose() { visibility.delete(listener) } } },
    onDidDispose(listener: () => void) { disposed.add(listener); return { dispose() { disposed.delete(listener) } } },
    webview: {
      options: {}, html: "", cspSource: "test:",
      asWebviewUri: (uri: { path: string }) => uri.path,
      onDidReceiveMessage(listener: (message: ViewMessage | PageMessage) => void) { receive = listener; return { dispose() { receive = undefined } } },
      postMessage(message: HostMessage) { messages.push(message); return Promise.resolve(true) },
    },
  }
}

// oxlint-disable-next-line anti-slop/no-module-mocking -- boundary: VS Code supplies this module only inside its extension host; this faithful webview port leaves ChatViewProvider and its routing real
mock.module("vscode", () => ({
  Uri: { file: (path: string) => ({ path }), joinPath: (base: { path: string }, ...parts: string[]) => ({ path: [base.path, ...parts].join("/") }) },
  commands: {
    getCommands: async () => HOST_COMMANDS,
  },
  env: { clipboard: { writeText: async (text: string) => { clipboardWrites.push(text) } } },
  window: {
    state: { get focused() { return editorWindow.focused } },
    onDidChangeWindowState(listener: () => void) { editorWindow.listeners.add(listener); return { dispose() { editorWindow.listeners.delete(listener) } } },
    // The sidebar view is resolved by VS Code once the provider is registered.
    registerWebviewViewProvider(_viewType: string, provider: { resolveWebviewView(view: ReturnType<typeof panel>): void }) {
      const view = panel()
      sidebars.push(view)
      provider.resolveWebviewView(view)
      return { dispose() {} }
    },
  },
}))
const vscode = await import("vscode")
const { ChatViewProvider } = await import("./chat-view.js")

function summary(sessionId: string): ClientSummary {
  return {
    health: { kind: "healthy" }, ready: true, sessionId, rootSessionId: sessionId, sessionTitle: undefined, executionCwd: undefined,
    activity: undefined, busy: false, budget: undefined, hasUsableProvider: true, providers: [],
  }
}

async function settle() { for (let index = 0; index < 8; index++) await Promise.resolve() }

/** Mounts a chat view of `host`, as VS Code does once the provider is registered. */
function chatView(host: InstanceType<typeof ChatViewProvider>) {
  vscode.window.registerWebviewViewProvider(ChatViewProvider.viewTypes[1], host)
  return sidebars.pop()!
}

/** Waits for the page the runtime's bundle names; the mount resolves it over the socket. */
async function served(view: ReturnType<typeof panel>) {
  while (!/webview\.js/.test(view.webview.html)) await new Promise(resolve => setTimeout(resolve, 1))
}

// The host learns where the client lives from the account service, so the
// test is one: it answers every attach with a fixed bundle.
const directory = mkdtempSync(join(tmpdir(), "flywheel-chat-view-"))
const target = { socketPath: join(directory, "runtime.sock"), projectRoot: "/project", credential: "test" }
const client = { kind: "client", target, ensureRuntime: async () => {} } as const
let respondClient: ((socket: net.Socket) => void) | undefined
const server = net.createServer(socket => {
  socket.once("data", () => {
    if (respondClient) respondClient(socket)
    else socket.end(`{"flywheel":"account.client","dir":"/runtime/webview/editor","identity":"${IDENTITY}"}\n`)
  })
})
beforeAll(() => new Promise<void>(resolve => server.listen(target.socketPath, resolve)))
afterAll(() => { server.close(); rmSync(directory, { recursive: true, force: true }) })

test("the clipboard capability writes through VS Code's system clipboard", async () => {
  const host = new ChatViewProvider(() => {}, () => {}, { content: client })
  try {
    const view = chatView(host)
    await served(view)
    view.send({ type: "capability", requestId: 1, request: { name: "writeClipboardText", text: "session-full-id" } })
    await settle()
    assert.deepEqual(clipboardWrites, ["session-full-id"])
    assert.ok(view.messages.some(message => message.type === "capability.result" && message.requestId === 1 && message.ok))
  } finally {
    host.dispose()
  }
})

test("replacement retains the old page during preparation, swaps only on correlated commit, and refuses stale commits", async () => {
  const host = new ChatViewProvider(() => {}, () => {}, { content: client })
  const original = mountComposerSubmission({ question: {
    kind: "question", toolUseId: "ask", timestamp: 1,
    questions: [{ question: "Which?", multiSelect: false, choices: [{ kind: "option", choiceId: "file", label: "File", requiresText: true }] }],
  } })
  try {
    const view = chatView(host)
    await served(view)
    view.send({ type: "ready" })
    await settle()
    const oldHtml = view.webview.html
    const generation = Number(/data-page-generation="(\d+)"/.exec(oldHtml)?.[1])
    let answer = (_socket: net.Socket) => {}
    const requested = new Promise<net.Socket>((resolve) => { answer = resolve })
    respondClient = answer
    let nativeState: unknown
    const storage = editorInputReloadStorage({
      // oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: native editor state returns opaque saved bytes
      getState: () => nativeState,
      setState: (state) => { nativeState = state },
    }, "editor")
    const invoke = async (requestId: number, name: "prepareReload" | "commitReload") => {
      view.send({ type: "capability", requestId, request: { name, generation, transactionId: 1 } })
      while (!view.messages.some(message => message.type === "capability.result" && message.requestId === requestId)) await new Promise(resolve => setTimeout(resolve, 1))
      assert.ok(view.messages.some(message => message.type === "capability.result" && message.requestId === requestId && message.ok))
    }
    const reload = createInputReload({
      prepare: () => invoke(7, "prepareReload"), settled: original.settle,
      capture: () => ({ version: 1, scope: "editor", composer: original.capture() }),
      save: storage.save, hold: () => () => {},
      commit: () => invoke(8, "commitReload"),
      report: (message) => { throw new Error(message) },
    })
    const replacement = reload.replace()
    const socket = await requested
    assert.equal(view.webview.html, oldHtml)
    host.command({ type: "insertText", text: "still editable" })
    assert.deepEqual(view.messages.at(-1), { type: "command", command: { type: "insertText", text: "still editable" } })
    original.type("typed during preparation")
    await original.attach("first.txt")
    await original.attach("second.txt")
    original.remove("first.txt")
    original.clickQuestion("File")
    original.typeQuestion("File: Which?", "choice during preparation")
    socket.end(`{"flywheel":"account.client","dir":"/runtime/new/editor","identity":"${"cd".repeat(32)}"}\n`)
    await replacement
    assert.match(view.webview.html, /\/runtime\/new\/editor\/webview\.js/)
    const saved = await storage.load()
    assert.ok(saved?.composer)
    original.dispose()
    const successor = mountComposerSubmission()
    try {
      successor.adopt(saved.composer)
      assert.equal(successor.text(), "typed during preparation")
      assert.equal(successor.attachmentCount(), 1)
      assert.equal(successor.capture().active.attachments[0]?.marker, "[File #2 second.txt]")
      assert.equal(successor.capture().active.attachments[0]?.data, btoa("contents"))
      assert.deepEqual(successor.capture().questions, saved.composer.questions)
      assert.equal(successor.questionAnswers.length, 0)
      assert.equal(successor.sent.length, 0)
      assert.notEqual(await storage.load(), undefined, "the checkpoint remains saved until adoption")
      await storage.consume()
      assert.equal(await storage.load(), undefined)
    } finally { successor.dispose() }
    const replacementHtml = view.webview.html
    view.send({ type: "capability", requestId: 9, request: { name: "commitReload", generation, transactionId: 1 } })
    await settle()
    assert.equal(view.webview.html, replacementHtml)
    assert.ok(view.messages.some(message => message.type === "capability.result" && message.requestId === 9 && !message.ok))
  } finally {
    original.dispose()
    respondClient = undefined
    host.dispose()
  }
})

test("a malformed client bundle fails replacement preparation without swapping the page", async () => {
  const host = new ChatViewProvider(() => {}, () => {}, { content: client })
  try {
    const view = chatView(host)
    await served(view)
    const oldHtml = view.webview.html
    const generation = Number(/data-page-generation="(\d+)"/.exec(oldHtml)?.[1])
    respondClient = (socket) => { socket.end('{"flywheel":"account.client","error":"unavailable"}\n') }
    view.send({ type: "capability", requestId: 10, request: { name: "prepareReload", generation, transactionId: 2 } })
    while (!view.messages.some(message => message.type === "capability.result" && message.requestId === 10)) await new Promise(resolve => setTimeout(resolve, 1))
    assert.equal(view.webview.html, oldHtml)
    assert.deepEqual(view.messages.find(message => message.type === "capability.result" && message.requestId === 10), {
      type: "capability.result", requestId: 10, ok: false, error: "Account attach response is malformed",
    })
  } finally { respondClient = undefined; host.dispose() }
})

test("a version-1 client reload request replaces its rejected bundle on a version-2 host", async () => {
  const host = new ChatViewProvider(() => {}, () => {}, { content: client })
  try {
    const view = chatView(host)
    await served(view)
    const oldHtml = view.webview.html
    respondClient = socket => socket.end(`{"flywheel":"account.client","dir":"/runtime/successor/editor","identity":"${"ef".repeat(32)}"}\n`)
    view.send({ type: "capability", requestId: 11, request: { name: "reload" } })
    while (!view.messages.some(message => message.type === "capability.result" && message.requestId === 11)) await new Promise(resolve => setTimeout(resolve, 1))
    assert.match(view.webview.html, /\/runtime\/successor\/editor\/webview\.js/)
    assert.notEqual(view.webview.html, oldHtml)
    assert.ok(view.messages.some(message => message.type === "capability.result" && message.requestId === 11 && message.ok))
  } finally { respondClient = undefined; host.dispose() }
})

test("the panel goes from a status page to the client and keeps the commands asked for on the way", async () => {
  const diagnostics: string[] = []
  const actions: string[] = []
  const host = new ChatViewProvider(line => diagnostics.push(line), id => { actions.push(id) })
  const view = chatView(host)
  try {
    // Before the runtime listens the panel says what the editor is doing,
    // and a command asked for there has no client to reach.
    assert.match(view.webview.html, /Starting Flywheel/)
    host.insertText("dropped")
    await settle()
    view.send({ type: "pageAction", id: "log" })
    await settle()
    assert.deepEqual(actions, ["log"])

    let ensured = 0
    host.show({ ...client, ensureRuntime: async () => { ensured++ } })
    host.insertText("kept")
    await served(view)
    // The page states what the client offers at every attach and what it
    // checks at mount: the bundle's identity and this host's contract. Only
    // the nonce's script runs, beside a transcript of untrusted model output.
    assert.match(view.webview.html, /\/runtime\/webview\/editor\/webview\.js/)
    assert.match(view.webview.html, new RegExp(`data-client-identity="${IDENTITY}"`))
    assert.match(view.webview.html, /data-host-contract="2"/)
    assert.deepEqual(view.webview.options, { enableScripts: true, localResourceRoots: [{ path: "/runtime/webview/editor" }] })
    const nonce = /script-src 'nonce-([^']+)'/.exec(view.webview.html)?.[1]
    assert.match(view.webview.html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none';/)
    assert.ok(nonce !== undefined && view.webview.html.includes(`<script nonce="${nonce}"`))
    view.send({ type: "ready" })
    await settle()
    assert.ok(diagnostics.includes(`client served from /runtime/webview/editor (${IDENTITY})`))
    assert.deepEqual(view.messages.filter(message => message.type === "command"), [{ type: "command", command: { type: "insertText", text: "kept" } }])
    view.send({ type: "capability", requestId: 1, request: { name: "ensureRuntime" } })
    while (!view.messages.some(message => message.type === "capability.result" && message.requestId === 1)) await new Promise(resolve => setTimeout(resolve, 1))
    assert.equal(ensured, 1)
    view.send({ type: "summary", summary: summary("chat") })
    assert.equal(host.latestSummary?.sessionId, "chat")

    // A runtime that goes away puts its page back without a reload, and the
    // summary of the replaced client goes with it.
    host.show({ kind: "page", page: { title: "Flywheel could not start", body: "cause", actions: [] } })
    assert.match(view.webview.html, /Flywheel could not start/)
    assert.doesNotMatch(view.webview.html, /webview\.js/)
    assert.equal(host.latestSummary, undefined)
  } finally {
    view.dispose()
    host.dispose()
  }
})

test("a reloaded page gets its own channels, and the old page's streams close", async () => {
  // A service that names its client and holds every runtime channel open.
  const runtime = { ...target, socketPath: join(directory, "held.sock") }
  const held: net.Socket[] = []
  const requests: string[] = []
  const service = net.createServer(socket => {
    socket.once("data", (bytes) => {
      if (bytes.toString().includes('"intent":"client"')) {
        requests.push(bytes.toString())
        socket.end(`{"flywheel":"account.client","dir":"/runtime/webview/editor","identity":"${IDENTITY}"}\n`)
        return
      }
      held.push(socket)
      socket.write('{"flywheel":"account.attach.ready"}\n')
    })
  })
  await new Promise<void>(resolve => service.listen(runtime.socketPath, resolve))
  const host = new ChatViewProvider(() => {}, () => {}, { content: { kind: "client", target: runtime, ensureRuntime: async () => {} } })
  const view = chatView(host)
  const opened = () => view.messages.filter(message => message.type === "socket.opened").length
  try {
    await served(view)
    view.send({ type: "ready" })
    await settle()
    view.send({ type: "socket.open", id: 1 })
    while (opened() < 1) await new Promise(resolve => setTimeout(resolve, 1))

    // Developer: Reload Webviews: the same view, a new page, the same ids.
    view.send({ type: "ready" })
    await settle()
    view.send({ type: "socket.open", id: 1 })
    while (opened() < 2) await new Promise(resolve => setTimeout(resolve, 1))
    while (!held[0]!.destroyed && held[0]!.readyState !== "closed") await new Promise(resolve => setTimeout(resolve, 1))
    assert.deepEqual(requests, ['{"flywheel":"account.attach","intent":"client","host":"editor","credential":"test"}\n'])
    assert.equal(held.length, 2)
    assert.ok(!held[1]!.destroyed)
  } finally {
    host.dispose()
    for (const socket of held) socket.destroy()
    service.close()
  }
})

test("the chat view tells its client whether the window has focus and the view shows", async () => {
  const host = new ChatViewProvider(() => {}, () => {}, { content: client })
  const view = chatView(host)
  try {
    await served(view)
    view.send({ type: "ready" })
    await settle()
    assert.deepEqual(view.messages.find(message => message.type === "hostCommands"), { type: "hostCommands", ids: HOST_COMMANDS, attention: { windowFocused: true, viewVisible: true } })
    view.setVisible(false)
    focusWindow(false)
    view.setVisible(true)
    focusWindow(true)
    assert.deepEqual(view.messages.filter(message => message.type === "attention"), [
      { type: "attention", attention: { windowFocused: true, viewVisible: false } },
      { type: "attention", attention: { windowFocused: false, viewVisible: false } },
      { type: "attention", attention: { windowFocused: false, viewVisible: true } },
      { type: "attention", attention: { windowFocused: true, viewVisible: true } },
    ])
  } finally {
    view.dispose()
    host.dispose()
  }
})
