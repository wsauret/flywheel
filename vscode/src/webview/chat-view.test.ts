import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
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
/** The files that the mocked editor shows, in order. */
const shownDocuments: string[] = []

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
    showTextDocument: async (uri: { path: string }) => { shownDocuments.push(uri.path) },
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

/** A project whose data the runtime moved into the Flywheel folder, with a panel on it. */
let movedProjects = 0
async function movedProject({ knowsDataFolders = true } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-open-file-")))
  const save = (path: string): string => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "text")
    return path
  }
  const root = join(home, "code", "app")
  const data = join(home, ".flywheel", "projects", "app-01234567")
  const other = join(home, ".flywheel", "projects", "other-01234567")
  save(join(root, "src", "a.ts"))
  const renamedFrom = join(home, "code", "before")
  /** What the runtime was asked after it named its client. */
  const questions: unknown[] = []
  // A socket path has room for about 100 bytes, which a long temporary directory takes up almost alone.
  const socketPath = join(directory, `moved-${++movedProjects}.sock`)
  const service = net.createServer(socket => {
    socket.on("error", () => {})
    socket.once("data", (bytes) => {
      const attach = JSON.parse(bytes.toString())
      if (attach.intent === "client") {
        socket.end(`{"flywheel":"account.client","dir":"/runtime/webview/editor","identity":"${IDENTITY}"}\n`)
        return
      }
      questions.push(attach.request)
      if (!knowsDataFolders) {
        socket.end()
        return
      }
      socket.end(`${JSON.stringify({ flywheel: "account.project", answer: { kind: "data-folder", directory: data, former: [join(root, ".flywheel"), join(renamedFrom, ".flywheel")] } })}\n`)
    })
  })
  await new Promise<void>(resolve => service.listen(socketPath, resolve))
  const host = new ChatViewProvider(() => {}, () => {}, { content: { kind: "client", target: { socketPath, projectRoot: root, credential: "test" }, ensureRuntime: async () => {} } })
  const view = chatView(host)
  await served(view)
  let requestId = 0
  return {
    home, root, renamedFrom, data, other, save, questions,
    /** Asks for the file as a transcript link does, and answers what the editor opened, or why it opened nothing. */
    async open(path: string) {
      requestId += 1
      const id = requestId
      shownDocuments.length = 0
      view.send({ type: "capability", requestId: id, request: { name: "openFile", path, executionCwd: root } })
      const answer = () => view.messages.find(message => message.type === "capability.result" && message.requestId === id)
      while (answer() === undefined) await new Promise(resolve => setTimeout(resolve, 1))
      const result = answer()
      if (result?.type === "capability.result" && !result.ok) return { refused: result.error }
      return { opened: [...shownDocuments] }
    },
    dispose() {
      host.dispose()
      service.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test("a link opens a file of the session's folder and a scratch file of the project, also by its path from before the data moved", async () => {
  const project = await movedProject()
  try {
    assert.deepEqual(await project.open("src/a.ts"), { opened: [join(project.root, "src", "a.ts")] })
    const note = project.save(join(project.data, "sessions", "one", "scratch", "notes", "plan.md"))
    assert.deepEqual(await project.open(note), { opened: [note] })
    assert.deepEqual(await project.open(".flywheel/sessions/one/scratch/notes/plan.md"), { opened: [note] })
    assert.deepEqual(await project.open(join(project.renamedFrom, ".flywheel", "sessions", "one", "scratch", "notes", "plan.md")), { opened: [note] })
    assert.deepEqual(project.questions, Array.from({ length: 3 }, () => ({ kind: "data-folder", root: project.root })))
    // What an earlier Flywheel left in the project's folder is a file of that folder.
    const left = project.save(join(project.root, ".flywheel", "sessions", "two", "scratch", "left.md"))
    assert.deepEqual(await project.open(left), { opened: [left] })
  } finally { project.dispose() }
})

test("a link to a source file that is gone reaches the editor without a question to the runtime", async () => {
  const project = await movedProject()
  try {
    assert.deepEqual(await project.open("src/gone.ts"), { opened: [join(project.root, "src", "gone.ts")] })
    assert.match((await project.open(join(project.home, "elsewhere.ts"))).refused ?? "", /in neither/)
    assert.deepEqual(project.questions, [])
  } finally { project.dispose() }
})

test("a runtime that knows no question for a data folder has the scratch files in the project's folder", async () => {
  const project = await movedProject({ knowsDataFolders: false })
  try {
    const gone = join(project.root, ".flywheel", "sessions", "one", "scratch", "gone.md")
    assert.deepEqual(await project.open(gone), { opened: [gone] })
    assert.equal(project.questions.length, 1)
  } finally { project.dispose() }
})

test("a link opens nothing else of the Flywheel folder, whatever path it takes there", async () => {
  const project = await movedProject()
  const { home, root, data, other, save } = project
  try {
    const secret = save(join(home, ".flywheel", "flywheel.toml"))
    const scratch = join(data, "sessions", "one", "scratch")
    save(join(scratch, "plan.md"))
    symlinkSync(secret, join(scratch, "link.toml"))
    symlinkSync(join(home, ".flywheel"), join(scratch, "folder"))
    const paths = [
      secret, save(join(home, ".flywheel", "auth", "profiles", "work", "auth.json")),
      save(join(other, "sessions", "one", "scratch", "plan.md")),
      ...["settings.toml", "project.json", "flywheel.sqlite", "memory/MEMORY.json", "sessions/one/owner.pid"].map((name) => save(join(data, name))),
      `${scratch}/../../../settings.toml`, `${scratch}/../../../../../flywheel.toml`, relative(root, secret),
      join(scratch, "link.toml"), join(scratch, "folder", "flywheel.toml"), scratch,
    ]
    for (const path of paths) {
      const { opened, refused } = await project.open(path)
      assert.deepEqual({ path, opened, says: refused?.includes("scratch folders") }, { path, opened: undefined, says: true })
    }
  } finally { project.dispose() }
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
