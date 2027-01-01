import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { createComponent, createRoot } from "solid-js"
import type { CaptureSurfaceOpener } from "../../../../src/protocol/client/commands/surface-presentation.js"
import type { RuntimeCommandCatalog } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { createReadRetry } from "../../../../src/protocol/client/runtime/background-reads.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { RuntimeHealth } from "../../../../src/protocol/runtime/app-service-types.js"
import type { LocalChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { ProviderSetup } from "../../../../src/protocol/client/providers/provider-setup.js"
import type { SessionMemory } from "../../client/session/residents/session-residents.js"
import type { QueryAnswer } from "../../../../tests/helpers/runtime-dispatch.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { fakeClientHost, fakePanelSettings, fakeSessionView, fakeViewState } from "../client-context-fixture.js"
import type { ClientCommand } from "../../../../src/protocol/client/host/host-contract.js"
import { createClientActions } from "../../client/actions.js"
import { createReadingPlaces } from "../../client/reading/reading-place.js"
import type { AccountHostCapability, AccountTarget, PushHostCapability, RemoteHostSnapshot, RemoteHostCapability } from "../../host.js"
import type { BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import type { WebModule } from "../../web-module.js"
import type { HistoryEntryState } from "../screens/screen-stack.js"
import { App, type AppProps } from "../app.js"
import { createChildPanel } from "../child-panel/child-panel.js"
import { createPromptOwner } from "../composer/prompt-owner.js"
import { WEB_MODULES } from "../../modules.js"
import type { PanelSettings } from "../../client/session-settings.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { createElement, insert, MemoryElement, nodes, textContent, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"

/** A held project and a host that can publish real placement and auth changes. */
/** What the held project publishes; `health` and `publish` change it. */
interface HeldProject {
  health: RuntimeHealth
  providerSetup: ProviderSetup
  projectRoot: string | undefined
  localSubmissions: readonly LocalChatSubmission[]
  /** Module views that a test published over the idle ones. */
  modules: Partial<ReturnType<typeof fakeViewState>["modules"]>
}

export function createAppReadiness(options: { readonly phone?: boolean; readonly watching?: boolean; readonly account?: AccountHostCapability; readonly initialAccountTarget?: AccountTarget; readonly push?: PushHostCapability; readonly cold?: boolean; readonly settingsUnread?: boolean; readonly noProvider?: boolean; readonly chat?: boolean; readonly notices?: AppProps["session"]["notices"]; readonly child?: boolean; readonly sessionCount?: number; readonly waiting?: readonly string[]; readonly moduleIds?: readonly ModuleId[]; readonly modules?: readonly WebModule[]; readonly catalog?: RuntimeCommandCatalog; readonly connection?: RuntimeConnection; readonly chatSearch?: QueryAnswer<"chatSearch">; /** The rows of the agents list. */ readonly background?: readonly BackgroundWorkRow[]; /** What a settings read answers after a write. */ readonly written?: Partial<PanelSettings> } = {}) {
  const changes = new Set<() => void>()
  const sent: string[] = []
  const uses: string[] = []
  const themeBackgrounds: (string | undefined)[] = []
  const needsYou: number[] = []
  const newChats: string[] = []
  const landings: (readonly [string, string])[] = []
  let reconnects = 0
  let appearances = 0
  const remoteChanges = new Set<(snapshot: RemoteHostSnapshot) => void>()
  let command: (command: ClientCommand) => void = () => {}
  let capture: CaptureSurfaceOpener = () => () => {}
  const noticeOpeners = new Set<(sessionId: string) => void>()
  const selected = { runtimeId: "machine", placementId: "project" }
  const live = { id: "project", projectLabel: "Project", version: "test", protocolVersion: 2, state: "live" } as const
  let remoteSnapshot: RemoteHostSnapshot = {
    deviceLabel: "Phone", selected, pairing: { status: "idle" },
    ...(options.push ? {} : { install: { browser: "Safari", place: "home-screen", steps: [{ glyph: "share", label: "Share" }, { glyph: "add-home", label: "Add to Home Screen" }], canPrompt: false } }),
    runtimes: [{ runtimeId: "machine", label: "Machine", relay: "wss://example.invalid", placements: options.watching ? [] : [live], presence: options.watching ? "watching" : "online" }],
  }
  const remote: RemoteHostCapability = {
    deviceId: "phone",
    snapshot: () => remoteSnapshot,
    onChange: listener => { remoteChanges.add(listener); return () => { remoteChanges.delete(listener) } },
    select() {}, forget: async () => {}, pair: async () => {}, setLabel: async () => {}, createProject: async (runtimeId) => ({ runtimeId, placementId: "created" }),
  }
  const memories = new Map<string, SessionMemory>()
  const held: HeldProject = {
    health: { kind: "healthy" },
    providerSetup: options.noProvider ? "none" : "usable",
    projectRoot: options.cold ? undefined : "/workspace",
    localSubmissions: (options.waiting ?? []).map((text, index) => ({ id: `waiting-${index}`, input: { text }, timestamp: index, delivery: { kind: "waiting" } })),
    modules: {},
  }
  const idle = fakeViewState()
  let theme: string | undefined
  let written: Partial<PanelSettings> = {}
  let settingsRead = !options.settingsUnread
  const panelSettings = () => fakePanelSettings({
    theme,
    moduleIds: options.moduleIds ?? (options.phone ? WEB_MODULES.filter((module: WebModule) => module.hostPresence).map(module => module.id) : []),
    compactionThreshold: 270_000,
    ...written,
  })
  let selectedSession = options.child ? "chat-1" : options.chat ? "chat" : undefined
  const session = fakeSessionView({
    get sessionId() { return selectedSession }, rootSessionId: options.chat || options.child ? "chat" : undefined,
    ...(options.notices ? { notices: options.notices } : {}),
    ...(options.background ? { backgroundIndex: { status: "ready" as const, rows: options.background } } : {}),
    openAround: async (sessionId, target) => { landings.push([sessionId, target]); return undefined },
    get providerSetup() { return held.providerSetup },
    get localSubmissions() { return held.localSubmissions },
    get modules() { return { ...idle.modules, ...(options.phone ? { remote: { relayUrl: "wss://example.invalid", connection: "connected" as const, devices: [], attachedClients: 1, pairing: null, lastError: null, pushPublicKey: "key", projects: [] } } : {}), ...held.modules } },
    send: async (text) => { sent.push(text) },
    openNew: async () => { newChats.push("opened") },
    get panelSettings() { return currentHeld(panelSettings()) },
    onChange: (listener) => { changes.add(listener); return () => { changes.delete(listener) } },
    workspace: {
      get projectRoot() { return held.projectRoot },
      get health() { return held.health },
      sessions: Array.from({ length: options.sessionCount ?? 1 }, (_, index) => ({
        id: index === 0 ? "chat" : `chat-${index}`, kind: "chat", title: index === 0 ? "Chat" : `Chat ${index}`, shortTitle: index === 0 ? "Chat" : `Chat ${index}`,
        lifecycleState: "active", activity: "idle", inputMode: { kind: "chat" }, createdAt: "2026-10-19T00:00:00.000Z", lastUpdated: "2026-10-19T00:00:00.000Z",
        notices: [], executionCwd: "/workspace", ...(options.child && index === 1 ? { parentSessionId: "chat" } : {}),
        totalsLoading: false, totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalTokens: 0, contextPercent: 0, contextPromptTokens: 0, durationMs: 0,
      })),
      desktopNotifier: {
        permission: () => "unsupported", request: async () => "unsupported", show: () => {}, onChange: () => () => {},
        onOpen: (listener) => { noticeOpeners.add(listener); return () => { noticeOpeners.delete(listener) } },
      },
      recordCommandUse: async name => { uses.push(name) },
      get settings() { return settingsRead ? panelSettings() : undefined },
      refreshSettings: async () => {
        written = options.written ?? {}
        for (const listener of changes) listener()
      },
      memory: (id) => { const memory = memories.get(id) ?? {}; memories.set(id, memory); return memory },
    },
  })
  if (options.catalog) session.workspace.commands.accept(options.catalog)
  // The default lane never opens, so surfaces read only what the session holds.
  const connection = options.connection ?? fakeRuntimeConnection(options.chatSearch ? { queries: { chatSearch: options.chatSearch } } : {}, { ...fakeLanes({ open: false }).client, reconnect: () => { reconnects++ }, appeared: () => { appearances++ } })
  const actions = createClientActions({ session, connection, capabilities: {}, report() {}, captureSurfaceOpener: () => capture() })
  const prompts = createPromptOwner()
  const props: AppProps = {
    exit: () => {},
    prompts, panel: createChildPanel({ center: session, prompts, history: { state: undefined, pushState() {}, replaceState() {}, go() {} } }), session, connection, actions, readingPlaces: createReadingPlaces({ tab: undefined, shared: undefined }),
    host: fakeClientHost({
      initialAccountTarget: options.initialAccountTarget,
      capabilities: {
        account: options.account,
        ...(options.phone ? { remote, push: options.push ?? { state: () => "default", current: async () => undefined, subscribe: async () => undefined, unsubscribe: async () => {} } } : {}),
      },
      onSummary: summary => { needsYou.push(summary.needsYou ?? 0) },
      onThemeBackground: background => { themeBackgrounds.push(background) },
    }),
    onCommand: listener => { command = listener; return () => {} },
    onReport: () => () => {}, onCaptureSurfaceOpener: listener => { capture = listener; return () => {} },
    modules: options.modules ?? WEB_MODULES,
  }
  return {
    props,
    backgroundRead: () => createReadRetry(connection, "view", () => {}),
    uses,
    themeBackgrounds,
    needsYou,
    newChats,
    landings,
    theme(name: string | undefined) {
      theme = name
      settingsRead = true
      for (const listener of changes) listener()
    },
    capture: () => capture(),
    sent: () => sent,
    reconnects: () => reconnects,
    /** How many times the page told its connection that the runtime appeared. */
    appearances: () => appearances,
    command: (value: ClientCommand) => command(value),
    /** A click on the desktop notice of a question that `sessionId` asks. */
    openNotice: (sessionId: string) => { for (const open of noticeOpeners) open(sessionId) },
    health(health: RuntimeHealth) {
      held.health = health
      held.localSubmissions = []
      for (const listener of changes) listener()
    },
    publish(providerSetup: "none" | "usable", projectRoot = held.projectRoot) {
      held.providerSetup = providerSetup
      held.projectRoot = projectRoot
      held.localSubmissions = []
      for (const listener of changes) listener()
    },
    /** Another session is selected, as by the runtime, Back or a notification. */
    select(sessionId: string) {
      selectedSession = sessionId
      for (const listener of changes) listener()
    },
    views(modules: HeldProject["modules"]) {
      held.modules = modules
      for (const listener of changes) listener()
    },
    presence(state: "live" | "offline" | "dormant") {
      remoteSnapshot = { ...remoteSnapshot, runtimes: remoteSnapshot.runtimes.map(machine => ({
        ...machine, presence: state === "offline" ? "offline" : "online",
        placements: state === "offline" ? [] : [{ ...live, state: state === "dormant" ? "dormant" : "live" }],
      })) }
      for (const listener of remoteChanges) listener(remoteSnapshot)
    },
    dispose() {
      session.workspace.dispose()
    },
  }
}

/** The history of a tab, which a reload keeps. */
export interface TabHistory { readonly entries: readonly unknown[]; readonly paths: readonly (string | undefined)[]; readonly index: number }

interface AppPageOptions { readonly phone?: boolean; readonly chat?: boolean; readonly historyState?: unknown; readonly tab?: TabHistory | undefined; readonly wide?: boolean; readonly storage?: Map<string, string> }

/** Installs the browser page that the real App reaches, without a layout engine, until `restore`. */
export function installAppPage(options: AppPageOptions = {}) {
  const resizes = new Set<() => void>()
  const root = createElement("root")
  const view = root.ownerDocument.defaultView
  const previousMatchMedia = Object.getOwnPropertyDescriptor(view, "matchMedia")
  Object.defineProperty(view, "matchMedia", { configurable: true, value: () => ({ matches: false }) })
  // A browser history that Back walks and that tells its popstate listeners.
  const entries: unknown[] = options.tab ? [...options.tab.entries] : [options.historyState ?? (options.chat ? { flywheelScreen: "chat" } : undefined)]
  /** The page address of each entry. */
  const paths: (string | undefined)[] = [...options.tab?.paths ?? ["/"]]
  let entryIndex = options.tab?.index ?? 0
  type PopListener = (event: { readonly state: unknown }) => void
  const popListeners = new Set<PopListener>()
  /** At the window a capture listener hears a pop first. */
  const popCaptures = new Set<PopListener>()
  const traverse = (delta: number) => {
    if (entries.length <= entryIndex + delta || entryIndex + delta < 0) return
    entryIndex += delta
    for (const listener of [...popCaptures, ...popListeners]) listener({ state: entries[entryIndex] })
  }
  const storage = options.storage ?? new Map<string, string>()
  const shims = {
    HTMLElement: MemoryElement, HTMLTextAreaElement: MemoryElement, HTMLInputElement: MemoryElement,
    document: root.ownerDocument,
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    history: {
      get state() { return entries[entryIndex] },
      replaceState(state: HistoryEntryState, _title?: string, path = paths[entryIndex]) { entries[entryIndex] = state; paths[entryIndex] = path },
      pushState(state: HistoryEntryState, _title?: string, path = paths[entryIndex]) { entries.splice(++entryIndex, entries.length, state); paths[entryIndex] = path },
      back() { traverse(-1) },
      forward() { traverse(1) },
      go: traverse,
    },
    window: {
      addEventListener(type: string, listener: PopListener, capture?: boolean) { if (type === "popstate") (capture ? popCaptures : popListeners).add(listener) },
      removeEventListener(type: string, listener: PopListener, capture?: boolean) { if (type === "popstate") (capture ? popCaptures : popListeners).delete(listener) },
      matchMedia: () => ({ matches: false }),
    },
    ResizeObserver: class {
      constructor(callback: () => void) { resizes.add(callback) }
      observe() {}
      disconnect() {}
    },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ lineHeight: "20", getPropertyValue: (key: string) => key === "--fw-fg" ? "#fff" : "#222" }),
    matchMedia: (query: string) => ({ matches: query === (options.phone ? "(pointer: coarse)" : "(pointer: fine)"), addEventListener() {}, removeEventListener() {} }),
  }
  const originals = Object.keys(shims).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(shims)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return {
    root,
    history: shims.history,
    pathname: () => paths[entryIndex] ?? "/",
    tab: (): TabHistory => structuredClone({ entries, paths, index: entryIndex }),
    elements: () => nodes(root),
    textOf: textContent,
    text: () => textContent(root),
    /** A key that bubbles to the page's document. */
    key: (event: FixtureEvent) => { root.ownerDocument.dispatch("keydown", event) },
    /** Lays the page out with a pane of `paneWidth`; a workspace panel needs 600. */
    layout(paneWidth = 1000, clientWidth = options.phone && !options.wide ? 390 : 1600) {
      const client = nodes(root).find(node => node.properties.class === "client")
      if (client) client.clientWidth = clientWidth
      for (const node of nodes(root)) Object.assign(node, { getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600, width: node.properties.class === "workspace-fit" ? 600 : node.properties.class === "workspace-panel" ? 0 : paneWidth }) })
      for (const resize of resizes) resize()
    },
    restore() {
      if (previousMatchMedia) Object.defineProperty(view, "matchMedia", previousMatchMedia)
      else Reflect.deleteProperty(view, "matchMedia")
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

/** Runs the real App and its navigation surfaces over a held project. */
export function mountAppReadiness(options: Parameters<typeof createAppReadiness>[0] & AppPageOptions = {}) {
  const app = createAppReadiness(options)
  const { root, history: _history, pathname: _pathname, tab: _tab, restore, ...page } = installAppPage(options)
  return createRoot(dispose => {
    insert(root, createComponent(App, app.props))
    return {
      ...app, ...page,
      dispose() {
        dispose()
        app.dispose()
        restore()
      },
    }
  })
}
