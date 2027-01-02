import { createComponent, createRoot, createSignal, For, Show } from "solid-js"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../src/protocol/runtime/app-service-types.js"
import type { HydratedOutputBlockBody } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { createBlockDisclosure, type BlockDisclosure } from "./blocks/block-disclosure.js"
import { Block } from "./blocks/blocks.js"
import type { WebModuleClient, WebModuleClientHost } from "../../web-module-client.js"
import type { FileLink } from "../files/linked-file.js"
import { Markdown } from "./blocks/text/markdown-view.js"
import type { FileChangeBody } from "../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { FileDiff } from "./blocks/text/file-diff.js"
import { createElement, insert, MemoryElement, textContent, nodes } from "../../test-support/render-ownership-host-fixture.js"
import { ActivityStatus, type ActivityState } from "./activity/activity-status.js"
import { Transcript } from "./transcript.js"
import { FindBar } from "./reading/find-bar.js"
import { FindProvider } from "./reading/find-target.js"
import { fakeRuntimeConnection, type FakeConnectionScript } from "../../test-support/runtime-connection-fixture.js"
import { createTranscriptTiming, RowTime, TranscriptClock } from "./reading/row-time.js"
import { blockEndTimes } from "../../client/session/residents/tool-runs.js"
import { presentedBlock } from "../../client/session/residents/presented-block-fixture.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { createUnreadWatches, type UnreadWatch } from "../../../../src/protocol/client/chat/transcript/transcript-store-paging.js"
import type { MutationEvidenceReader } from "../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { actionKey } from "../../client/action-key.js"
import { ClientContext, ClientExtensionsProvider, type ClientContextValue } from "../client-context.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import type { TranscriptChange, TranscriptStore } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { useSessionActions } from "../sessions/session-actions.js"
import { statusView } from "../../../../tests/helpers/runtime-views.js"
import { fakeClient, fakeClientActions, fakeClientHost, fakePanelSettings, fakeSessionView, fakeViewState, fakeWebModuleHost } from "../client-context-fixture.js"
import { createReadingPlaces, type ReadingPlaces } from "../../client/reading/reading-place.js"
import type { ReadingState } from "../../client/reading/reading-state.js"
import type { SessionMemory } from "../../client/session/residents/session-residents.js"
import { createNestedAgentsFeed } from "../../../../src/protocol/client/work/nested-agents.js"
import { agentGroupClient } from "./blocks/agents/agent-group-fixture.js"

type HostNode = ReturnType<typeof createElement>

/** What modules add to the transcript of a mount. `create` makes their clients, which outlive each transcript, and
 *  `client` replaces members of the page's client. */
interface TranscriptExtension {
  readonly create: (host: WebModuleClientHost) => readonly Partial<WebModuleClient>[]
  readonly client?: Partial<ClientContextValue>
}

/** Publishes resident frames through the production transcript and its row
 *  ownership. `restored` is the place a reload handed this mount, or the
 *  places of the page, which two mounts share as pages of one browser do. */
export function mountToolGroup(initial: readonly FrontendOutputBlock[] | { sessionId: string; store: TranscriptStore }, restored?: ReadingState | ReadingPlaces, showThinking = false, canOpenFiles = false, evidenceReader?: MutationEvidenceReader, find?: FakeConnectionScript, extension?: TranscriptExtension) {
  const arrival = "store" in initial ? initial : undefined
  const noop = () => {}
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  const mutationCallbacks = new Map<() => void, Map<HostNode, readonly string[]>>()
  const resizes = new Set<() => void>()
  type HostRange = ReturnType<HostNode["ownerDocument"]["createRange"]>
  const highlights = new Map<string, Set<HostRange>>()
  const intersections = new Map<HostNode, (entries: { isIntersecting: boolean }[]) => void>()
  const shims = {
    getComputedStyle: () => ({ lineHeight: "20", scrollPaddingTop: "0px", scrollPaddingBottom: "80px" }),
    ResizeObserver: class {
      constructor(private readonly callback: () => void) {}
      observe() { resizes.add(this.callback) }
      disconnect() { resizes.delete(this.callback) }
    },
    Element: MemoryElement,
    HTMLElement: MemoryElement,
    // A press the tests send is no touch.
    PointerEvent: class { readonly pointerType = "mouse" },
    IntersectionObserver: class {
      constructor(private readonly notify: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(node: HostNode) { intersections.set(node, this.notify) }
      disconnect() { for (const [node, notify] of intersections) if (notify === this.notify) intersections.delete(node) }
    },
    MutationObserver: class {
      constructor(private readonly callback: () => void) {}
      observe(target: HostNode, options: MutationObserverInit) {
        const targets = mutationCallbacks.get(this.callback) ?? new Map<HostNode, readonly string[]>()
        targets.set(target, options.attributeFilter ?? [])
        mutationCallbacks.set(this.callback, targets)
      }
      disconnect() { mutationCallbacks.delete(this.callback) }
    },
    CSS: { escape: (value: string) => value, highlights },
    Highlight: class extends Set<HostRange> {
      constructor(...ranges: HostRange[]) { super(ranges) }
    },
    NodeFilter: { SHOW_TEXT: 4 },
    // A touch the tests send is a plain `{ touches }`, which no sideways drag reads as its own.
    TouchEvent: class { readonly touches: readonly unknown[] = [] },
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
  }
  const originals = Object.keys(shims).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(shims)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  /** Only observers of an attribute of a node receive its change. */
  const attributeChanged = (node: HostNode, attribute: string) => {
    for (const [notify, targets] of mutationCallbacks) if (targets.get(node)?.includes(attribute)) notify()
  }
  return createRoot(dispose => {
    const [state, setState] = createSignal(fakeViewState({
      sessionId: arrival?.sessionId ?? "render-ownership", blocks: "store" in initial ? [] : initial, roleAssignments: () => undefined,
      subscribeRoleAssignments: () => noop, subscribeStatus: () => noop,
      bodies: {}, streamingToolText: {}, visibleMessageCount: 0,
      atTail: true, localSubmissions: [], hasBefore: false, status: "ready",
      transcriptAvailable: true, activity: "executing_tools", interruptible: true,
      settledOutputPosition: null, appliedOutputPosition: 1, startBlockIndex: 0, windowGeneration: 0,
      settings: fakePanelSettings({ showThinking }),
    }))
    const [attention, setAttention] = createSignal<{ readonly sessionId: string; readonly sequence: number }>()
    const [markedBlock, markBlock] = createSignal<string | undefined>(undefined, { equals: false })
    const watchRequests: string[] = []
    const hydrationRequests: string[] = []
    const deliveries = new Map<string, ReturnType<typeof createUnreadWatches>["receive"]>()
    let jumps = 0
    const pageRequests: ((loaded: boolean) => void)[] = []
    const newerRequests: ((loaded: boolean) => void)[] = []
    const [readAhead, setReadAhead] = createSignal<boolean>()
    const [working, setWorking] = createSignal<string>()
    const openedFiles: string[] = []
    const detached: string[] = []
    const terminated: string[] = []
    let requestedPages = 0
    let requestedNewer = 0
    const aroundRequests: { readonly index: number; readonly signal: AbortSignal; readonly settle: (answer: "held" | "gone" | "unread") => void }[] = []
    const connection = fakeRuntimeConnection(find)
    const memories = new Map<string, SessionMemory>()
    let store = arrival?.store
    const session = fakeSessionView({
      get transcript() { return store },
      workspace: {
        memory: (id) => {
          let memory = memories.get(id)
          if (memory === undefined) {
            const [first, publish] = createSignal<UnreadWatch>()
            const { receive, seen, unread } = createUnreadWatches(publish)
            deliveries.set(id, receive)
            memory = { watches: { first, seen, unread } }
            memories.set(id, memory)
          }
          return memory
        },
      },
    })
    const actions = fakeClientActions({
      selectSession: noop,
      searchTranscripts: request => connection.query({ type: "transcriptSearch", request }),
      canOpenFiles, openFile: (path) => { openedFiles.push(path) }, working: (key) => working() === key, hydrateBody: id => { hydrationRequests.push(id) }, mutationEvidence: evidenceReader,
      openAround: async (_session, id, mode) => { watchRequests.push(id); return mode === "block" ? id : `tool:${id}` },
      detachBash: id => { detached.push(id) }, terminateBackground: (_session, id) => { terminated.push(id) },
      loadOlder: () => new Promise<boolean>(resolve => { pageRequests.push(resolve); requestedPages += 1 }), jumpToLatest: () => { jumps++ },
      loadNewer: () => new Promise<boolean>(resolve => { newerRequests.push(resolve); requestedNewer += 1 }),
      loadAround: (index, signal) => new Promise(settle => { aroundRequests.push({ index, signal, settle }) }),
    }, session)
    const readingPlaces = restored && "keep" in restored ? restored : createReadingPlaces({ tab: undefined, shared: undefined, adopted: restored })
    const host = fakeClientHost(arrival && { initialAccountTarget: { kind: "session", sessionId: arrival.sessionId } })
    const client = fakeClient({ state, actions, session, readingPlaces, attention, markedBlock, markBlock, connection, host, ...extension?.client })
    const moduleClients = extension?.create(fakeWebModuleHost({ state, connection: client.connection, session, actions: client.actions }))
    const [mount, setMount] = createSignal(1)
    const root = createElement("root")
    root.properties.class = "pane-resident"
    let change: ((id: string, value: TranscriptChange) => void) | undefined
    let select!: ReturnType<typeof useSessionActions>["onSelect"]
    insert(root, createComponent(ClientContext.Provider, {
      value: client,
      get children() {
        select = useSessionActions().onSelect
        const transcript = () => createComponent(Transcript, {
          get paging() { return readAhead() === undefined ? "manual" : readAhead() ? "ahead" : "paused" },
        })
        if (moduleClients) return createComponent(ClientExtensionsProvider, { value: moduleClients.map((members): WebModuleClient => ({
          provide: render => render(), header: () => undefined, surface: () => undefined, input: () => undefined, coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
          ...members,
        })), get children() { return createComponent(Show, { get when() { return mount() }, keyed: true, children: () => transcript() }) } })
        if (!find) return transcript()
        return createComponent(FindProvider, {
          get children() { return [createComponent(FindBar, {
            query: "", onClose: noop,
            onTranscriptChange(listener) { change = listener; return () => { change = undefined } },
          }), transcript()] },
        })
      },
    }))
    const withClass = (name: string) => nodes(root).filter(node => typeof node.properties.class === "string" && node.properties.class.split(" ").includes(name))
    // The pane sets the width of a scroller, and the text in it does not.
    for (const scroller of withClass("transcript")) scroller.properties.rectWidth = 100
    return {
      dispose() {
        dispose()
        frames.clear()
        for (const [name, descriptor] of originals) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor)
          else Reflect.deleteProperty(globalThis, name)
        }
      },
      /** Mounts the transcript again under the same module clients. */
      remount() { setMount(current => current + 1) },
      publish: (changes: Partial<ClientViewState>) => setState({ ...state(), ...changes }),
      openWaiting(sessionId: string, since: number, transcript: TranscriptStore) {
        store = transcript
        setState({ ...state(), waitingById: new Map([[sessionId, { sessionId, openedAt: since }]]) })
        select(sessionId)
      },
      transcriptChange: (value: TranscriptChange) => change?.("render-ownership", value),
      markBlock,
      highlights,
      hydrationRequests,
      show(node: HostNode) { intersections.get(node)?.([{ isIntersecting: true }]) },
      memory: () => session.workspace.memory(state().sessionId ?? ""),
      receiveWatch: (id: string, count: number, added: number) => deliveries.get(state().sessionId ?? "")?.(id, count, added),
      watchRequests: () => watchRequests,
      watchJump: () => withClass("jump-watch")[0],
      attend: () => setAttention((previous) => ({ sessionId: state().sessionId ?? "", sequence: (previous?.sequence ?? 0) + 1 })),
      jumps: () => jumps,
      /** How many older pages the transcript asked for. */
      pageRequests: () => requestedPages,
      /** Settles the oldest page request still open. */
      settlePage: (loaded: boolean) => pageRequests.shift()?.(loaded),
      /** Whether the transcript reads ahead, as the chat a phone shows does. */
      readAhead: setReadAhead,
      /** How many newer pages the transcript asked for, and settling the oldest open one. */
      newerRequests: () => requestedNewer,
      settleNewer: (loaded: boolean) => newerRequests.shift()?.(loaded),
      /** Runs the action that loads a page in one direction, or none. */
      loading: (direction: "older" | "newer" | undefined) => setWorking(direction && actionKey(`load-${direction}`, state().sessionId)),
      /** The control that asks for earlier messages, when it shows. */
      loadControl: () => withClass("load-older")[0],
      laterControl: () => withClass("load-newer")[0],
      /** The reads around an index that the transcript asked for, oldest first. */
      aroundRequests,
      /** The reading place that the next page finds now. */
      reading: () => readingPlaces.of(state().sessionId ?? ""),
      /** Reports a transcript mutation to its observers, as the browser does after a render. */
      mutate() {
        for (const notify of mutationCallbacks.keys()) notify()
      },
      /** Reports a layout change that mutated nothing, such as a rotation. */
      resize() { for (const notify of resizes) notify() },
      /** Presses `node` as far as the transcript's own listener hears it. */
      press(node: HostNode) { withClass("transcript")[0]?.dispatch("click", { target: node }) },
      setPaneInert(inert: boolean) {
        root.properties.inert = inert
        attributeChanged(root, "inert")
      },
      /** The composer publishes its height in the style of the containing pane. */
      publishComposerHeight() { attributeChanged(root, "style") },
      /** Runs the animation frame callbacks requested so far. */
      frame() {
        const pending = [...frames.values()]
        frames.clear()
        for (const run of pending) run(0)
      },
      viewport: () => withClass("transcript")[0],
      wrapper: () => nodes(root).find(node => node.properties["data-tool-stretch"] !== undefined),
      header: () => withClass("tool-head")[0]?.children.find(node => node.tag === "button"),
      details: () => withClass("tool-detail"),
      fileLinks: () => nodes(root).filter(node => node.properties.title === "Open this file in the editor"),
      openedFiles: () => openedFiles,
      detached: () => detached,
      terminated: () => terminated,
      liveMarkers: () => withClass("marker-dot").filter(node => node.properties.class === "marker-dot live" || (typeof node.properties.classList === "object" && node.properties.classList !== null && "live" in node.properties.classList && node.properties.classList.live === true)).length,
      text: () => textContent(root),
      elements: () => nodes(root),
      /** Each rendered row by its key, with the node that renders it. */
      rows: () => withClass("row").flatMap(node => typeof node.properties["data-block"] === "string" ? [{ id: node.properties["data-block"], node }] : []),
      /** Whether the first tool group shows its calls. */
      groupOpen: () => withClass("tool-group-head")[0]?.properties["aria-expanded"],
      /** Whether the way back to the tail shows, which a reader away from it sees. */
      awayFromTail: () => withClass("jump-latest").length > 0,
      /** Whether the turn fold line shows its work, or undefined with no fold. */
      foldOpen: () => withClass("turn-fold")[0]?.properties["aria-expanded"],
      toggleFold() {
        const click = withClass("turn-fold")[0]?.properties.onClick
        if (typeof click !== "function") throw new TypeError("Missing turn fold")
        click()
      },
      toggle() {
        const click = withClass("tool-group-head")[0]?.properties.onClick
        if (typeof click !== "function") throw new TypeError("Missing tool group disclosure")
        click()
      },
    }
  })
}

let measurementMounts = 0
let restoreMeasurements = () => {}
const measurements = new Map<object, { height: number; resize: () => void }>()

function acquireMeasurements() {
  if (measurementMounts++ > 0) return
  const originals = ["getComputedStyle", "ResizeObserver"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: () => ({ lineHeight: "20" }) })
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: class implements ResizeObserver {
    readonly elements = new Set<Element>()
    constructor(readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      const entry = { height: 0, resize: () => this.callback([], this) }
      measurements.set(element, entry)
      this.elements.add(element)
      Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => entry.height })
      entry.resize()
    }
    unobserve(element: Element) { measurements.delete(element); this.elements.delete(element) }
    disconnect() { for (const element of this.elements) this.unobserve(element) }
  } })
  restoreMeasurements = () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
}

/** Exercises timing publication with the same row-local clock inputs as the transcript. */
export function mountTimedRows(initial: readonly FrontendOutputBlock[]) {
  return createRoot(dispose => {
    const timing = createTranscriptTiming(() => false)
    let endReads = 0
    const publish = (blocks: readonly FrontendOutputBlock[]) => timing.publish(blockEndTimes(blocks), new Set())
    publish(initial)
    const root = createElement("root")
    insert(root, createComponent(TranscriptClock.Provider, {
      value: { now: () => 100000, hold: timing.hold, running: timing.running, end: id => { endReads++; return timing.end(id) } },
      get children() { return For({
        each: initial,
        children: (block: FrontendOutputBlock) => createComponent(RowTime, { timestamp: block.timestamp, id: blockIdentity(block) }),
      }) },
    }))
    return { dispose, publish, reads: () => endReads, text: () => textContent(root) }
  })
}

type ActivityFrame = Omit<ActivityState, "streamingOutputChars"> & Partial<Pick<ActivityState, "streamingOutputChars">> & {
  readonly sessionId: string | undefined
  readonly transcriptText: string
  readonly now?: number
}

/** Mounts a sent row with the transcript owner's separately loaded body. */
export function mountUserMessage(initial: Extract<FrontendOutputBlock, { kind: "userMessage" }>, initialBody?: HydratedOutputBlockBody, disclosure: BlockDisclosure = createBlockDisclosure()) {
  acquireMeasurements()
  let disposed = false
  return createRoot((dispose) => {
    const [block, setBlock] = createSignal(initial)
    const [body, setBody] = createSignal(initialBody)
    const root = createElement("root")
    const hydrationRequests: string[] = []
    insert(root, createComponent(Block, {
      get block() { return presentedBlock(block()) },
      get body() { return body() },
      sessionId: "render-ownership",
      disclosure,
      canOpenFiles: false,
      onOpenFile() {},
      onHydrate(id) { hydrationRequests.push(id) },
      onTerminateBackground() {},
      onDetachBash() {},
      working: () => false,
      onSelectSession() {},
      roleAssignments: { get: () => undefined, subscribe: () => () => {} },
      nestedAgents: { get: () => undefined, subscribe: () => () => {} },
      statuses: { get: () => undefined, subscribe: () => () => {} },
      writeSyntaxTheme: "nord",
    }))
    return {
      dispose: () => {
        if (disposed) return
        disposed = true
        dispose()
        if (--measurementMounts === 0) restoreMeasurements()
      },
      setBlock, setBody, hydrationRequests, disclosure,
      measureHeight: (next: number) => {
        for (const node of nodes(root)) {
          const entry = measurements.get(node)
          if (entry) { entry.height = next; entry.resize() }
        }
      },
      toggleText: () => {
        const button = nodes(root).find(node => node.tag === "button" && /Show more|Show less/.test(textContent(node)))
        const click = button?.properties.onClick
        if (typeof click !== "function") throw new TypeError("Missing text disclosure control")
        click()
      },
      text: () => textContent(root),
      images: () => nodes(root).filter(node => node.tag === "img"),
    }
  })
}

/** Runs the actual block's computations under browser Solid ownership. */
export function mountTool(initial: FrontendToolEntry) {
  return createRoot((dispose) => {
    const [entry, setEntry] = createSignal(initial)
    const disclosure = createBlockDisclosure()
    const setOpen = (open: boolean) => disclosure.setOpen("render-ownership", `tool:${initial.id}`, open)
    setOpen(true)
    createComponent(Block, {
      get block() { return presentedBlock(entry()) },
      sessionId: "render-ownership",
      disclosure,
      canOpenFiles: false,
      onOpenFile() {},
      onHydrate() {},
      onTerminateBackground() {},
      onDetachBash() {},
      working: () => false,
      onSelectSession() {},
      roleAssignments: { get: () => undefined, subscribe: () => () => {} },
      nestedAgents: { get: () => undefined, subscribe: () => () => {} },
      statuses: { get: () => undefined, subscribe: () => () => {} },
      writeSyntaxTheme: "nord",
    })
    return { setEntry, setOpen, dispose }
  })
}

/** Mounts the transcript status against live session activity. */
const DEFAULT_ACTIVITY_FRAME: ActivityFrame = {
  sessionId: "session-a",
  activity: "generating",
  transcriptAvailable: true,
  atTail: true,
  settledOutputPosition: 1,
  appliedOutputPosition: 0,
  transcriptText: "",
}

export function mountActivityStatus(initial: ActivityFrame = DEFAULT_ACTIVITY_FRAME) {
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame
  const originalCancelAnimationFrame = globalThis.cancelAnimationFrame
  let nextFrameId = 1
  let frames = new Map<number, FrameRequestCallback>()
  globalThis.requestAnimationFrame = (callback) => {
    const id = nextFrameId
    nextFrameId += 1
    frames.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { frames.delete(id) }
  return createRoot((dispose) => {
    const [frame, setFrame] = createSignal<ActivityFrame>(initial)
    const root = createElement("root")
    insert(root, Show({
      get when(): string | undefined { return frame().sessionId },
      keyed: true as const,
      children: (_sessionId: string) => createComponent(TranscriptClock.Provider, {
        value: { now: () => frame().now ?? Date.now(), hold() {}, end: () => undefined },
        get children() { return createComponent(ActivityStatus, {
          get state() { return { streamingOutputChars: 0, ...frame() } },
        }) },
      }),
    }))
    const status = () => nodes(root).find(node => typeof node.properties.class === "string" && node.properties.class.split(" ").includes("activity-status"))
    const statusText = () => {
      const node = status()
      return node === undefined ? "" : textContent(node)
    }
    return {
      dispose() {
        dispose()
        globalThis.requestAnimationFrame = originalRequestAnimationFrame
        globalThis.cancelAnimationFrame = originalCancelAnimationFrame
      },
      setFrame(next: ActivityFrame) { setFrame(next) },
      publish() { setFrame({ ...frame() }) },
      flushFrame() {
        const current = frames
        frames = new Map()
        for (const frameCallback of current.values()) {
          frameCallback(performance.now())
        }
      },
      pendingFrames: () => frames.size,
      statusExiting: () => {
        const classList = status()?.properties.classList
        return typeof classList === "object" && classList !== null && "hidden" in classList && classList.hidden === true
      },
      statusHidden: () => status()?.properties["aria-hidden"] === true,
      statusNode: status,
      statusText,
      statusCount: () => nodes(root).find(node => node.tag === "span" && textContent(node).endsWith(" tokens")),
      /** Runs a transition on the row, as a browser does while the row collapses or opens, until the test ends it. */
      transition() {
        const row = status()
        const running = Promise.withResolvers<void>()
        if (row !== undefined) row.properties.animations = [{ finished: running.promise }]
        const end = () => { if (row !== undefined) row.properties.animations = [] }
        return {
          finish() { end(); running.resolve() },
          cancel() { end(); running.reject(new DOMException("The transition was cancelled.", "AbortError")) },
        }
      },
      text: () => `${frame().transcriptText}${status()?.properties["aria-hidden"] === true ? "" : statusText()}`,
    }
  })
}

/** Mounts streaming Markdown using the host's opaque parsed-markup nodes. It is the text of one row, unless `within` states another place. */
export function mountMarkdown(initial: string, options: { readonly canOpenFiles?: boolean; readonly within?: Omit<FileLink, "path" | "line"> | undefined; readonly live?: boolean } = {}) {
  return createRoot((dispose) => {
    const [source, publish] = createSignal({ text: initial })
    const [live, setLive] = createSignal(options.live === true)
    const root = createElement("root")
    const opened: FileLink[] = []
    const queries: string[] = []
    const within = "within" in options ? options.within : { sessionId: "render-ownership", blockId: "text:1" }
    const client = fakeClient({ actions: fakeClientActions({ canOpenFiles: options.canOpenFiles ?? false }), openFileLink: (link) => { opened.push(link) }, connection: fakeRuntimeConnection({ onQuery: ({ type }) => { queries.push(type) } }) })
    insert(root, createComponent(ClientContext.Provider, {
      value: client,
      get children() { return createComponent(Markdown, { class: "markdown", within, get live() { return live() }, get source() { return source().text } }) },
    }))
    const body = () => nodes(root).find(node => node.properties.class === "markdown")
    return {
      dispose,
      publish: (text: string) => publish({ text }),
      settle: () => setLive(false),
      children: () => [...body()?.childNodes ?? []],
      text: () => textContent(root),
      opened,
      queries,
      /** Sends `type` to the document's one listener from inside the file link `path`, as an element that the browser parsed. */
      activate(type: "onClick" | "onKeyDown", path: string, key?: string, line?: string) {
        const handler = body()?.properties[type]
        if (typeof handler !== "function") throw new TypeError(`The document has no ${type} listener`)
        const original = Object.getOwnPropertyDescriptor(globalThis, "Element")
        class Link { closest(selector: string) { return selector === "[data-file]" ? { dataset: { file: path, ...(line === undefined ? {} : { line }) } } : null } }
        Object.defineProperty(globalThis, "Element", { configurable: true, writable: true, value: Link })
        try {
          handler({ target: new Link(), key, preventDefault() {} })
        } finally {
          if (original) Object.defineProperty(globalThis, "Element", original)
          else Reflect.deleteProperty(globalThis, "Element")
        }
      },
    }
  })
}

/** Mounts one agent group with the index of its session. */
export function mountAgentGroup(initial: Extract<FrontendOutputBlock, { kind: "agentGroup" }>, extension?: WebModuleClient, admittedActions: readonly ("subagent.interrupt" | "subagent.resume")[] = [], failDetail = false) {
  return createRoot((dispose) => {
    const nestedAgents = createNestedAgentsFeed()
    const [block, setBlock] = createSignal(initial)
    type Roles = import("../../../../src/protocol/auth/role-protocol-types.js").RoleAssignmentView
    const roleListeners = new Map<string, (view: Roles | undefined) => void>()
    const statusListeners = new Map<string, (view: import("../../../../src/protocol/session/status-protocol-types.js").StatusView | undefined) => void>()
    const root = createElement("root")
    const selectedSessions: string[] = []
    const terminated: string[] = []
    const controls = agentGroupClient(admittedActions, failDetail)
    insert(root, () => createComponent(ClientContext.Provider, {
      value: controls.client,
      get children() { return createComponent(ClientExtensionsProvider, {
      value: extension === undefined ? [] : [extension],
      get children() { return createComponent(Block, {
      get block() { return presentedBlock(block()) },
      sessionId: "render-ownership",
      disclosure: createBlockDisclosure(),
      canOpenFiles: false,
      onOpenFile() {},
      onHydrate() {},
      onTerminateBackground(_session, id) { terminated.push(id) },
      onDetachBash() {},
      working: () => false,
      onSelectSession(sessionId) { selectedSessions.push(sessionId) },
      roleAssignments: {
        get: () => undefined,
        subscribe(sessionId, listener) {
          roleListeners.set(sessionId, listener)
          return () => { roleListeners.delete(sessionId) }
        },
      },
      nestedAgents,
      statuses: {
        get: () => undefined,
        subscribe(sessionId, listener) {
          statusListeners.set(sessionId, listener)
          return () => { statusListeners.delete(sessionId) }
        },
      },
      writeSyntaxTheme: "nord",
      }) },
    }) },
    }))
    return {
      dispose() { dispose(); controls.dispose() },
      text: () => textContent(root),
      elements: () => nodes(root).filter(node => node.tag !== undefined),
      selectedSessions: () => selectedSessions,
      mutations: controls.mutations, terminated, failures: controls.failures, detailReads: controls.detailReads, confirmations: controls.confirmations,
      heldDetails: controls.heldDetails, replaceAdmission: controls.replaceAdmission,
      click(label: string, menu = false) {
        const button = nodes(root).find(node => node.tag === "button" && node.properties["aria-label"] === label && (!menu || node.properties.role === "menuitem"))
        const handler = button?.properties.onClick
        if (typeof handler !== "function") throw new TypeError(`Missing subagent control: ${label}`)
        handler({})
      },
      setBlock,
      /** Publishes the background index of the session. */
      setIndex: nestedAgents.publish,
      setRoles(sessionId: string, roles: Roles) { roleListeners.get(sessionId)?.(roles) },
      /** Publishes the status of a child that the card watches. */
      setChildStatus(sessionId: string, status: Pick<import("../../../../src/protocol/session/status-protocol-types.js").StatusView, "waitingOnBackgroundWork" | "replyWaits" | "activeBackgroundCommands" | "activeForegroundBashToolCallIds">) {
        statusListeners.get(sessionId)?.({ ...statusView(), ...status })
      },
      open() {
        const handler = nodes(root).find(node => node.tag === "button" && (node.properties.class === "agent-line-open" || node.properties.class === "disclosure"))?.properties.onClick
        if (typeof handler !== "function") throw new TypeError("The agent's row has no click handler")
        handler({})
      },
    }
  })
}

/** Publishes provisional file bodies through the resident diff renderer. */
export function mountFileDiff(initial: FileChangeBody) {
  return createRoot(dispose => {
    const [body, publish] = createSignal(initial)
    const root = createElement("root")
    insert(root, createComponent(FileDiff, { get body() { return body() } }))
    return {
      dispose, publish,
      body: () => nodes(root).find(node => node.properties.class === "diff"),
      text: () => textContent(root),
    }
  })
}
