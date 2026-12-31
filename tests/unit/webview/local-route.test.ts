import { UNTITLED_SESSION_TITLE } from "../../../src/protocol/runtime/untitled-session.js"
import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import { accountPinsKey, createAccountPins } from "../../../webview/src/client/session/account/account-pins.js"
import { fakeBrowserStorage } from "../../../webview/src/test-support/browser-storage-fixture.js"
import { createAddressFollower, pathForSession, sessionFromPath } from "../../../webview/local/route.js"
import { createWorkflowAgentAdoption, createWorkflowNavigation, type HistoryPort } from "../../../webview/src/modules/workflows/navigation.js"
import { currentHeld } from "../../helpers/current-held.js"
import { NO_READING, type WorkflowReading } from "../../../webview/src/modules/workflows/inspection.js"
import type { FrontendAttempt, LoadedWorkflowView } from "../../../src/protocol/session/workflow-view-protocol-types.js"
import { plainAgentTree } from "../../helpers/workflow-view.js"
import { importBuiltModule } from "../../../webview/src/test-support/import-built-module.js"
import { fileURLToPath } from "node:url"
import { headlessClient } from "../../../webview/src/session-host-loader-fixture.js"
import { selectionConnection } from "../../../webview/src/client/session/navigation/session-selection-fixture.js"
import { createHistoryPlaces } from "../../../webview/src/client/session/navigation/history-place.js"
import { createWorkspace } from "../../../webview/src/client/session/client-workspace.js"
import { createViewProjection, summaryOf } from "../../../webview/src/client/session/view-state.js"
import { navigationConnection } from "../../../webview/src/client/session/navigation/session-navigation-fixture.js"
import { settle } from "../../../webview/src/test-support/session-connection-fixture.js"
import type { ComposerCheckpoint } from "../../../webview/src/client/input/input-reload-checkpoint.js"
import type { HistoryEntryState } from "../../../webview/src/app/screens/screen-stack.js"

// The fixture compiles under the web client's JSX project, not the root test project.
const composerFixture = new URL("../../../webview/src/app/composer/composer-submission-loader-fixture.ts", import.meta.url).href
const { mountComposerSubmission }: { mountComposerSubmission(): {
  openChat(id: string): void; leaveSession(): void; type(text: string): void
  capture(): ComposerCheckpoint; adopt(checkpoint: ComposerCheckpoint): void
  text(): string; readonly sent: readonly unknown[]; dispose(): void
} } = await import(composerFixture)

// The boundary must replace the page entry on every platform. When the
// filter misses, the entry reads the real global document at load and the
// file fails with a ReferenceError that does not name the cause.
let entryReplaced = false
const bootstrap = await Bun.build({
  entrypoints: [fileURLToPath(new URL("../../../webview/local/main.tsx", import.meta.url))],
  target: "bun",
  conditions: ["browser"],
  plugins: [{
    name: "local-host-boundary",
    setup(builder) {
      builder.onLoad({ filter: /webview[\\/]local[\\/]main\.tsx$/ }, async ({ path }) => {
        entryReplaced = true
        return {
          contents: `import { document, window, location, history } from "local-test-host";\n${await Bun.file(path).text()}\nexport { host } from "local-test-host";\nexport function remount() { mountLocalClient(document.querySelector("#root"), "token") }
export function admit(ticket) { return mountLocalClient({ dataset: { lane: "dev" } }, "token", ticket) }
export { events, rejectGrant, reset, unavailable, transfer } from "local-test-host";`,
          loader: "tsx",
        }
      })
      builder.onResolve({ filter: /^local-test-host$/ }, () => ({ path: "host", namespace: "local-test" }))
      builder.onLoad({ filter: /.*/, namespace: "local-test" }, () => ({
        contents: `
          export let host;
          export const events = [];
          export const location = { pathname: "/session/old", host: "localhost", hash: "", assign(url) { events.push(url) } };
          export const history = {
            state: null,
            replaceState(state, unused, path) { this.state = state; if (path !== undefined) location.pathname = path },
            pushState(state, unused, path) { this.replaceState(state, unused, path) }
          };
          export const document = { querySelector: () => ({ dataset: {} }) };
          let storage = new Map();
          let refused = false;
          export function rejectGrant(value) { refused = value }
          let failures = 0;
          let incoming = "[]";
          export function unavailable(count) { failures = count }
          export function transfer(pins, destination) { incoming = pins; storage = destination }
          const tab = new Map();
          export function reset() { storage = new Map(); tab.clear(); history.state = null; events.length = 0; failures = 0; incoming = "[]" }
          export const window = {
            addEventListener() {},
            setTimeout(fn) { queueMicrotask(fn) },
            location, history,
            sessionStorage: { getItem: key => tab.get(key) ?? null, setItem: (key, value) => tab.set(key, value), removeItem: key => tab.delete(key) },
            localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
            async fetch(path, init) {
              const credential = new Headers(init.headers).get("X-Flywheel-Account");
              events.push([path, credential]);
              if (failures > 0) { failures--; return new Response(null, { status: 503 }) }
              if (refused) return new Response(null, { status: 403 });
              if (path.endsWith("/enter")) return Response.json({
                projectId: "beta", machineName: "Computer", machineId: "machine", grant: "grant",
                ...(credential === "ticket" ? { target: { kind: "session", sessionId: "same", action: "markUnread" }, pins: incoming } : {}),
              });
              if (path.endsWith("/offers")) {
                const input = JSON.parse(init.body);
                events.push([new Headers(init.headers).get("X-Flywheel-Client"), input]);
                return Response.json(input.kind === "read" ? [] : { kind: "refused", reason: "Gone" });
              }
              if (path.endsWith("/open")) {
                events.push(JSON.parse(init.body));
                return Response.json({ link: "http://127.0.0.1:43111/#token=c&account=next" });
              }
              return new Response("catalog");
            },
          };
          export function mountClient(root, options) { host = options; return { dispose() {}, command() {} } }
          export function consumeLocalBrowserToken() { return "token" }
          export function localSocketUrl() { return "ws://localhost" }
          export function reloadOnFreshLink() {}
          export function tokenAdmitted() {}
          export function applyTabIdentity() {}
          export function reloadWhenRestoredFromCache() {}
          export function mountHubPicker() {}
          export function showGate() {}
        `, loader: "js",
      }))
      builder.onResolve({ filter: /(?:src\/index|\/token|\/tab|\/gate)\.js$/ }, () => ({ path: "host", namespace: "local-test" }))
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    },
  }],
})
if (!bootstrap.success) throw new Error(bootstrap.logs.map(String).join("\n"))
if (!entryReplaced) throw new Error("local-host-boundary did not replace webview/local/main.tsx")
const bootstrapArtifact = bootstrap.outputs[0]
if (!bootstrapArtifact) throw new Error("Local host fixture produced no entrypoint")
const localHost: { host: import("../../../webview/src/host.js").ClientHost; remount(): void; admit(ticket?: string): Promise<void>; events: unknown[]; unavailable(count: number): void; transfer(pins: string, destination: Map<string, string>): void; reset(): void; rejectGrant(value: boolean): void } = await importBuiltModule(bootstrapArtifact)

describe("local browser session address", () => {
  const summary = {
    ready: true, sessionId: "old", health: { kind: "healthy" }, rootSessionId: "old",
    sessionTitle: "Chat", executionCwd: "/project", activity: undefined, busy: false,
    budget: undefined, hasUsableProvider: true, providers: [], changes: undefined,
  } as const

  test("New Chat clears the previous session address and remains selected on replacement", async () => {
    const original = mountComposerSubmission()
    original.openChat("old")
    localHost.host.onSummary?.(summary)
    original.leaveSession()
    localHost.host.onSummary?.({ ...summary, sessionId: undefined })
    original.type("new chat words")
    const saved = { version: 1, scope: "headless", composer: original.capture() } as const
    original.dispose()
    localHost.remount()
    expect(localHost.host.initialSessionId).toBeUndefined()
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document")
    Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {}, removeEventListener() {} } })
    const connection = selectionConnection()
    headlessClient.setConnection(connection)
    const successor = headlessClient.mountForTest({
      ...localHost.host,
      inputStorage: { load: async () => saved, save: async () => {}, consume: async () => {} },
    })
    try {
      await settle()
      connection.publishCatalog()
      await settle()
      expect(headlessClient.session.sessionId).toBeUndefined()
      expect(connection.detailReads).toEqual([])
      const composer = mountComposerSubmission()
      try {
        composer.leaveSession()
        composer.adopt(saved.composer)
        expect(composer.text()).toBe("new chat words")
        expect(composer.sent).toEqual([])
      } finally { composer.dispose() }
    } finally {
      successor.dispose()
      if (previous) Object.defineProperty(globalThis, "document", previous)
      else Reflect.deleteProperty(globalThis, "document")
    }
  })
  test("returning from an older origin neither drops new pins nor restores removed pins", async () => {
    using storage = fakeBrowserStorage()
    localHost.reset()
    const key = accountPinsKey("machine")
    const pins = createAccountPins("machine")
    pins.togglePin("beta", "removed")
    const other = createAccountPins("machine")
    other.togglePin("alpha", "kept")
    const incoming = storage.values.get(key)
    if (!incoming) throw new Error("The source did not persist its pins")
    storage.values.clear()
    pins.togglePin("beta", "removed")
    pins.togglePin("beta", "kept")
    localHost.transfer(incoming, storage.values)
    await localHost.admit("ticket")
    const returned = createAccountPins("machine")
    expect(returned.pinned("alpha", "kept")).toBe(true)
    expect(returned.pinned("beta", "kept")).toBe(true)
    expect(returned.pinned("beta", "removed")).toBe(false)
  })

  test("a starting project retries the same ticket but sustained unavailability still mounts the project", async () => {
    localHost.reset()
    localHost.unavailable(1)
    await localHost.admit("ticket")
    expect(localHost.events).toEqual([["/account/dev/enter", "ticket"], ["/account/dev/enter", "ticket"]])
    expect(localHost.host.initialAccountTarget?.kind).toBe("session")
    localHost.unavailable(100)
    await localHost.admit()
    expect(localHost.host.capabilities.account).toBeUndefined()
    expect(localHost.events.length).toBeLessThan(100)
  })

  test("only a hub handoff or its grant adds the account, and its action survives reload until handled", async () => {
    localHost.reset()
    await localHost.admit()
    expect(localHost.host.capabilities.account).toBeUndefined()
    await localHost.admit("ticket")
    expect(localHost.host.initialAccountTarget).toEqual({ kind: "session", sessionId: "same", action: "markUnread" })
    expect(localHost.host.initialSessionId).toBeUndefined()
    await localHost.admit()
    expect(localHost.host.initialAccountTarget).toEqual({ kind: "session", sessionId: "same", action: "markUnread" })
    localHost.host.onAccountTargetHandled?.()
    await localHost.admit()
    expect(localHost.host.initialAccountTarget).toBeUndefined()
    const account = localHost.host.capabilities.account
    expect(account?.projectId).toBe("beta")
    const seen: string[] = []
    await account?.connect(chunk => seen.push(new TextDecoder().decode(chunk)), new AbortController().signal)
    expect(seen).toEqual(["catalog"])
    let commit: (() => void) | undefined
    await account?.open("gamma", { kind: "new" }, async leave => { commit = leave })
    expect(localHost.events).toHaveLength(6)
    commit?.()
    expect(localHost.events).toEqual([
      ["/account/dev/enter", "ticket"], ["/account/dev/enter", "grant"], ["/account/dev/enter", "grant"],
      ["/account/dev/feed", "grant"], ["/account/dev/open", "grant"],
      { projectId: "gamma", target: { kind: "new" }, pins: "[]" },
      "http://127.0.0.1:43111/#token=c&account=next",
    ])
    const offers = account?.projectOffers
    expect(offers?.folders).toBeUndefined()
    expect(await offers?.read()).toEqual([])
    const choice = { kind: "offer" as const, id: "opaque" }
    expect(await offers?.add(choice)).toEqual({ kind: "refused", reason: "Gone" })
    const client = localHost.events.at(-1)
    if (!Array.isArray(client)) throw new TypeError("No offer request")
    expect(client[0]).toBeString()
    expect(localHost.events.slice(-4)).toEqual([
      ["/account/dev/offers", "grant"], [client[0], { kind: "read" }],
      ["/account/dev/offers", "grant"], [client[0], choice],
    ])
    let revoked = false
    const stop = account?.onRevoked?.(() => { revoked = true })
    localHost.rejectGrant(true)
    try {
      await account?.connect(() => {}, new AbortController().signal).catch(() => {})
      expect(revoked).toBe(true)
    } finally {
      localHost.rejectGrant(false)
      stop?.()
    }
  })

  test("a lane release revokes the old page's account even when no listener answers another feed request", async () => {
    localHost.reset()
    await localHost.admit("ticket")
    let revoked = false
    const stop = localHost.host.capabilities.account?.onRevoked?.(() => { revoked = true })
    try {
      localHost.host.onSummary?.({ ...summary, health: { kind: "faulted", since: 0, refusal: { kind: "project-released" } } })
      expect(revoked).toBe(true)
    } finally { stop?.() }
  })

  test("round-trips session ids as a single encoded path segment and no selection as root", () => {
    const root = pathForSession(undefined)
    expect(root).toBe("/")
    expect(sessionFromPath(root)).toBeUndefined()
    const path = pathForSession("abc-123")
    expect(path).toBe("/session/abc-123")
    expect(sessionFromPath(path)).toBe("abc-123")
    const encoded = pathForSession("a/b c")
    expect(encoded).toBe("/session/a%2Fb%20c")
    expect(sessionFromPath(encoded)).toBe("a/b c")
  })

  test("rejects empty, nested, misnamed and malformed session paths", () => {
    expect(sessionFromPath("/session/")).toBeUndefined()
    expect(sessionFromPath("/session/abc/more")).toBeUndefined()
    expect(sessionFromPath("/sessions/abc")).toBeUndefined()
    expect(sessionFromPath("/session/%E0%A4%A")).toBeUndefined()
  })
})

/** One browser tab: its entries with their addresses, and the page that the
 *  local host and the client's workflow navigation share. */
function memoryTab(initialPath: string, state: HistoryEntryState | null = null) {
  const entries: { state: unknown; path: string }[] = [{ state, path: initialPath }]
  let index = 0
  const listeners = new Set<(event: { readonly state: unknown }) => void>()
  const at = () => entries[index]!
  const jump = (delta: number) => {
    if (entries[index + delta] === undefined) return
    index += delta
    for (const listener of listeners) listener({ state: at().state })
  }
  const history = {
    get state() { return at().state },
    pushState(next: HistoryEntryState, _unused: string, url?: string | URL | null) { const path = typeof url === "string" ? url : at().path; entries.splice(++index, entries.length, { state: next, path }) },
    replaceState(next: HistoryEntryState, _unused: string, url?: string | URL | null) { entries[index] = { state: next, path: typeof url === "string" ? url : at().path } },
  }
  const port: HistoryPort = {
    get state() { return at().state },
    pushState: (next) => history.pushState(next, ""),
    replaceState: (next) => history.replaceState(next, ""),
    back: () => jump(-1),
    addPopStateListener: (listener) => listeners.add(listener),
    removePopStateListener: (listener) => listeners.delete(listener),
  }
  return { history, port, location: { get pathname() { return at().path } }, listeners, entries: () => entries.length, jump, forward: () => jump(1) }
}

const usage = { totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalInputTokens: 0, totalOutputTokens: 0 }
const detail: WorkflowReading["detail"] = {
  workflowId: "run", title: "Run", workflowDefinitionId: "fixture", createdAt: "", lastUpdated: "",
  executionCwd: "", roleAssignments: { defaults: {}, overrides: {} }, launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: "tool" },
  auth: null, readability: "readable", admittedActions: [], totals: usage, policyUsage: usage,
  attribution: "available", durationMs: 0, streamingStartedAt: null, activeIntervals: [], totalsLoading: false,
}
const plain = (id = "agent"): WorkflowReading => {
  const attempts: readonly FrontendAttempt[] = [{ id, definitionId: id, briefId: id, name: "Agent", status: "running", sessionId: "member" }]
  return { detail, plan: currentHeld({ attemptsStatus: "loaded", state: "running", attempts, tree: plainAgentTree(attempts) }), live: [] }
}

/** One item that moves from its draft agent to its review agent. */
function item(later: boolean): WorkflowReading {
  const view: LoadedWorkflowView = {
    attemptsStatus: "loaded", state: "running",
    attempts: [
      { id: "draft-1", definitionId: "draft", briefId: "draft", name: "Draft", status: later ? "completed" : "running", sessionId: "member-draft" },
      ...(later ? [{ id: "review-1", definitionId: "review", briefId: "review", name: "Review", status: "running" as const, sessionId: "member-review" }] : []),
    ],
    tree: { nodes: [
      { id: "draft-phase", kind: "phase", form: "list", phaseId: "draft", label: "Draft", parentId: null, disposition: later ? "completed" : "running", list: { id: "items", expanded: true } },
      { id: "draft-node", kind: "agent", definitionId: "draft", label: "Draft", parentId: "draft-phase", disposition: later ? "completed" : "running", attempts: 1, currentAttemptId: "draft-1", item: { nodeId: "item", key: "a", label: "A", ordinal: 1, text: "a" } },
      { id: "review-phase", kind: "phase", form: "list", phaseId: "review", label: "Review", parentId: null, disposition: later ? "running" : "pending", list: { id: "items", expanded: true } },
      { id: "review-node", kind: "agent", definitionId: "review", label: "Review", parentId: "review-phase", disposition: later ? "running" : "pending", attempts: later ? 1 : 0, ...(later ? { currentAttemptId: "review-1" } : {}), item: { nodeId: "item", key: "a", label: "A", ordinal: 1, text: "a" } },
    ] },
  }
  return { detail, plan: currentHeld(view), live: [] }
}
const members = new Map([["member", "agent"], ["member-draft", "draft-1"], ["member-review", "review-1"]])

/** The local host and the client as `webview/local/main.tsx` and the
 *  workflows module compose them: the address follows each selection, a pop
 *  selects what its entry shows before the client hears it, and a selected
 *  member with no place is adopted. */
function mountPage(tab: ReturnType<typeof memoryTab>, initial: string | undefined, initialReading: WorkflowReading = plain()) {
  return createRoot((dispose) => {
    const address = createAddressFollower(tab)
    const [selected, setSelected] = createSignal(initial)
    const [reading, setReading] = createSignal(initialReading)
    const select = (id: string) => { setSelected(id); address.follow(id) }
    tab.listeners.add(() => { const id = address.popped(); if (id !== undefined) select(id) })
    const agents = createWorkflowNavigation({ reading, selected, select }, tab.port)
    createWorkflowAgentAdoption(agents, () => {
      const id = selected()
      if (id === undefined) return undefined
      const attemptId = members.get(id)
      return attemptId === undefined ? { id } : { id, workflowMembership: { kind: "attempt", workflowId: "run", attemptId } }
    }, reading, () => undefined)
    if (initial !== undefined) address.follow(initial)
    return { dispose, agents, selected, select, setReading }
  })
}

/** The page over a real session, as the local host and the mount compose
 *  them. The workflow's reading arrives only when a test sets it. */
function loadPage(tab: ReturnType<typeof memoryTab>, connection: ReturnType<typeof navigationConnection>["connection"]) {
  return createRoot((dispose) => {
    const places = createHistoryPlaces(tab.history, undefined)
    const address = createAddressFollower(tab)
    const initialSessionId = sessionFromPath(tab.location.pathname)
    const session = createWorkspace({ connection }).openView({ recordedWayBack: places.recorded, reuseHistoryEntry: places.reuse, ...(initialSessionId === undefined ? {} : { initialSessionId }) })
    const project = createViewProjection()
    const [frame, setFrame] = createSignal(project(session))
    const [reading, setReading] = createSignal<WorkflowReading>(NO_READING)
    const popped = () => { const id = address.popped(); if (id !== undefined) void session.select(id) }
    tab.listeners.add(popped)
    const agents = createWorkflowNavigation({ reading, selected: () => frame().sessionId, select: (id, link) => { void session.select(id, link) } }, tab.port)
    createWorkflowAgentAdoption(agents, () => summaryOf(frame(), frame().sessionId), reading, () => session.destination.openedFrom?.[0])
    const stops = [session.onChange(() => setFrame(project(session))), session.onChange(() => address.follow(session.sessionId)), session.onChange(() => places.keep(session))]
    return {
      session, agents, setReading,
      place: () => { const { sessionId, parentSessionId } = project(session); return [sessionId, parentSessionId] },
      dispose() { for (const stop of stops) stop(); tab.listeners.delete(popped); dispose(); session.workspace.dispose() },
    }
  })
}

describe("Back from a child that a forked chat's card opened on the local browser page", () => {
  test("returns view by view to the fork, and Forward to the children, also after a reload", async () => {
    const tab = memoryTab("/")
    const { connection } = navigationConnection({ rows: ["chat", "fork"] })
    let page = loadPage(tab, connection)
    try {
      await settle()
      await page.session.select("fork")
      await page.session.select("child", { label: "Review agent", parentSessionId: "fork" })
      await page.session.select("nested", { label: "Nested agent", parentSessionId: "child" })
      await settle()
      page.dispose()
      page = loadPage(tab, connection)
      await settle()
      await settle()
      expect(page.place()).toEqual(["nested", "child"])
      tab.port.back()
      await settle()
      expect(page.place()).toEqual(["child", "fork"])
      tab.port.back()
      await settle()
      expect(page.place()).toEqual(["fork", undefined])
      tab.forward()
      await settle()
      expect(page.place()).toEqual(["child", "fork"])
      // Another chat's own card of the child has its own way back.
      await page.session.select("chat")
      await page.session.select("child", { label: "Review agent", parentSessionId: "chat" })
      await settle()
      expect(page.place()).toEqual(["child", "chat"])
    } finally { page.dispose() }
  })

  test("returns view by view to the fork from a workflow agent that its link opened, when the page reloads as soon as its workflow is read", async () => {
    const tab = memoryTab("/")
    const { connection } = navigationConnection({ rows: ["chat", "fork"] })
    let page = loadPage(tab, connection)
    try {
      await settle()
      await page.session.select("fork")
      await page.session.select("child", { label: "Review agent", parentSessionId: "fork" })
      await page.session.select("member", { label: "Draft", parentSessionId: "child" })
      await settle()
      expect(page.agents.place()).toBeUndefined()
      page.setReading(plain("draft"))
      expect(page.agents.place()).toMatchObject({ kind: "agent", chatSessionId: "child" })
      page.dispose()
      page = loadPage(tab, connection)
      await settle()
      await settle()
      expect(page.agents.place()?.kind).toBe("agent")
      expect(page.place()).toEqual(["member", "child"])
      // A jump past the agent's entry reaches the one under it from a chat whose way back does not hold it.
      await page.session.select("chat")
      await settle()
      tab.jump(-2)
      await settle()
      expect(page.agents.place()).toBeUndefined()
      expect(page.place()).toEqual(["child", "fork"])
    } finally { page.dispose() }
  })
})

describe("Back and Forward past an unused new session on the local browser page", () => {
  const history = (rows: readonly string[]) => {
    const tab = memoryTab("/session/chat")
    const runtime = navigationConnection({ rows, createdTitle: UNTITLED_SESSION_TITLE, tail: (id) => ({ blocks: rows.includes(id) ? [{ kind: "text", id: "answer", content: "Done", timestamp: 0 }] : [], hasBefore: false }) })
    const page = loadPage(tab, runtime.connection)
    page.session.workspace.drafts.composing = () => false
    return { tab, page, shown: () => [page.session.sessionId, tab.location.pathname, page.session.opening] }
  }

  test("Back from the session opened after it goes to the one before it", async () => {
    const { tab, page, shown } = history(["chat", "other"])
    try {
      await settle()
      await page.session.openNew()
      await settle()
      expect(shown()).toEqual(["new-1", "/session/new-1", undefined])
      await page.session.select("other")
      await settle()
      expect(shown()).toEqual(["other", "/session/other", undefined])
      expect(tab.entries()).toBe(2)
      tab.port.back()
      await settle()
      expect(shown()).toEqual(["chat", "/session/chat", undefined])
    } finally { page.dispose() }
  })

  test("Forward to one that Back left stays on the session in front", async () => {
    const { tab, page, shown } = history(["chat"])
    try {
      await settle()
      await page.session.openNew()
      await settle()
      tab.port.back()
      await settle()
      expect(shown()).toEqual(["chat", "/session/chat", undefined])
      tab.forward()
      await settle()
      expect(shown()).toEqual(["chat", "/session/chat", undefined])
      expect(page.session.workspace.sessions.map(({ id }) => id)).toEqual(["chat"])
    } finally { page.dispose() }
  })
})

describe("Back from a workflow agent view on the local browser page", () => {
  test("preserves Back and Forward with the adoption effect and no host pop listener", () => {
    const tab = memoryTab("/")
    const page = createRoot(dispose => {
      const [selected, select] = createSignal("member")
      const reading = plain()
      const agents = createWorkflowNavigation({ reading: () => reading, selected, select }, tab.port)
      createWorkflowAgentAdoption(agents, () => selected() === "chat" ? undefined : ({
        id: selected(), workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "agent" },
      }), () => reading, () => undefined)
      return { dispose, agents, selected }
    })
    try {
      expect(page.agents.place()?.kind).toBe("agent")
      expect(tab.entries()).toBe(2)
      page.agents.back()
      expect(page.selected()).toBe("chat")
      expect(page.agents.place()).toBeUndefined()
      expect(tab.entries()).toBe(2)
      tab.forward()
      expect(page.selected()).toBe("member")
      expect(page.agents.place()?.kind).toBe("agent")
      page.agents.back()
      page.agents.openAgent("run", "chat", { agentNodeId: "agent", follow: false, historySessionId: "another" }, "chat")
      expect(page.selected()).toBe("another")
      page.agents.back()
      expect(page.selected()).toBe("chat")
      expect(page.agents.place()).toBeUndefined()
    } finally { page.dispose() }
    expect(tab.listeners.size).toBe(0)
  })
  test("returns to the chat whose inline card opened the agent, also after a reload", () => {
    const tab = memoryTab("/session/chat")
    const page = mountPage(tab, "chat")
    page.agents.openAgent("run", "chat", { agentNodeId: "agent", follow: true }, "chat")
    expect(page.selected()).toBe("member")
    expect(tab.location.pathname).toBe("/session/member")
    expect(tab.entries()).toBe(2)
    page.dispose()

    // The page opens its address once the lane is up, and the workflow's
    // view arrives after that.
    const reloaded = mountPage(tab, undefined, NO_READING)
    try {
      reloaded.select("member")
      reloaded.setReading(plain())
      expect(tab.entries()).toBe(2)
      expect(reloaded.agents.place()?.kind).toBe("agent")
      expect(reloaded.agents.back()).toBe(true)
      expect(reloaded.selected()).toBe("chat")
      expect(reloaded.agents.place()).toBeUndefined()
      expect(tab.location.pathname).toBe("/session/chat")
    } finally {
      reloaded.dispose()
    }
  })

  test("returns to the launching chat from an agent opened directly by its address", () => {
    const tab = memoryTab("/session/member")
    const page = mountPage(tab, "member")
    try {
      expect(tab.location.pathname).toBe("/session/member")
      expect(page.agents.place()?.kind).toBe("agent")
      expect(page.agents.back()).toBe(true)
      expect(page.selected()).toBe("chat")
      expect(tab.location.pathname).toBe("/session/chat")
    } finally {
      page.dispose()
    }
  })

  test("Back into a following agent that the person left keeps Forward to the session they went to, also after its item moved on", () => {
    const tab = memoryTab("/session/chat")
    const page = mountPage(tab, "chat", item(false))
    try {
      page.agents.openAgent("run", "chat", { agentNodeId: "draft-node", follow: true }, "chat")
      page.select("S")
      expect(page.selected()).toBe("S")
      expect(page.agents.place()).toBeUndefined()
      expect(tab.location.pathname).toBe("/session/S")
      tab.port.back()
      expect(page.selected()).toBe("member-draft")
      expect(page.agents.place()?.kind).toBe("agent")
      tab.forward()
      expect(page.selected()).toBe("S")
      expect(tab.location.pathname).toBe("/session/S")

      page.setReading(item(true))
      expect(page.selected()).toBe("S")
      expect(tab.location.pathname).toBe("/session/S")
      tab.port.back()
      expect(page.selected()).toBe("member-review")
      expect(page.agents.place()?.kind).toBe("agent")
      tab.forward()
      expect(page.selected()).toBe("S")
      expect(tab.location.pathname).toBe("/session/S")
    } finally {
      page.dispose()
    }
  })
})
