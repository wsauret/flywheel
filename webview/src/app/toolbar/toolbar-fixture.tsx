import assert from "node:assert/strict"
import { createComponent, createRoot, createSignal } from "solid-js"

import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { countStateRequests } from "../../../../tests/helpers/state-requests.js"
import type { BudgetSummary } from "../../../../src/protocol/client/host/host-contract.js"
import { DEFAULT_HEADER, type HeaderChange } from "../../../../src/protocol/client/session/header/header-choice.js"
import type { UpdateStatus } from "../../../../src/protocol/runtime/update-protocol-types.js"
import { DEFAULT_MODULE_IDS } from "../../../../src/protocol/runtime/module-ids.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import { WEB_MODULES } from "../../modules.js"
import { createElement, insert, MemoryElement, nodes, resizeElements, textContent, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { settle } from "../../test-support/session-connection-fixture.js"
import { ClientContext, ClientExtensionsProvider, type ClientContextValue } from "../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeSessionView, fakeSessionSummary, fakeViewState } from "../client-context-fixture.js"
import type { HeaderPlace } from "./header-place.js"
import type { PlacementLabels, ScreenStack } from "../screens/screen-stack.js"
import { Toolbar } from "./toolbar.js"

type FixtureNode = ReturnType<typeof createElement>
type EnabledModules = ReturnType<typeof fakePanelSettings>["moduleIds"]

const LOADING_BUDGET: BudgetSummary = { totalsLoading: true, compactionThreshold: 100_000 }

/** The frame of one open chat whose totals load, with `fields` in place of its own. */
function frame(fields: Partial<ClientViewState> = {}): ClientViewState {
  return fakeViewState({
    stage: "ready", sessionId: "session-a", sessions: [fakeSessionSummary({ id: "session-a", kind: "chat", title: "Session A" })],
    budget: LOADING_BUDGET, executionCwd: "/tmp/project", projectRoot: "/tmp/project", git: { directories: {} }, ...fields,
  })
}

/** The open chat once no runner holds it, with the time that its row recorded. */
export const stoppedSession = (durationMs: number) =>
  fakeSessionSummary({ id: "session-a", kind: "chat", title: "Session A", lifecycleState: "inactive", active: false, totalsLoading: false, durationMs })

/** The phone's screen stack showing the open chat under `placement`. */
function chatStack(placement: PlacementLabels | undefined): ScreenStack {
  return {
    screen: () => "chat", canForward: () => false, dragX: () => undefined, placement: () => placement,
    openChat() {}, showSessions() {}, back() {}, forward() {}, bindSwipe: () => () => {},
  }
}

function withClass(root: FixtureNode, className: string) {
  return nodes(root).find((node) => typeof node.properties.class === "string" && node.properties.class.split(" ").includes(className))
}

/** Whether the header left the control out for want of room. */
const isOut = (node: FixtureNode | undefined) => Object.entries(node?.properties.classList ?? {}).some(([name, on]) => name === "reading-out" && on === true)

/** Mounts the toolbar with `header` as the chosen readings and the module that owns Stats turned on. */
export function mountToolbarBudget(layout: "wide" | "folded" | "phone" | "narrow" = "wide", header: readonly string[] = DEFAULT_HEADER) {
  return createRoot((dispose) => {
    const withHeader = (ids: readonly string[], moduleIds: EnabledModules = DEFAULT_MODULE_IDS) => {
      const settings = fakePanelSettings({ header: ids, moduleIds })
      return { settings, panelSettings: currentHeld(settings) }
    }
    const [current, setCurrent] = createSignal(frame(withHeader(header)))
    const root = createElement("root")
    let compactions = 0
    let answerCompaction = () => {}
    const opened: string[] = []
    const invoked: string[] = []
    const changes: HeaderChange[] = []
    const links: string[] = []
    let answerSetting: (saved: boolean) => void = () => {}
    const scripted = countStateRequests(fakeRuntimeConnection())
    const owner = fakeClientActions({
      invokeCommand: (id) => { invoked.push(id) },
      openExternal: (url) => { links.push(url) },
      applySetting: (action) => {
        if (action.kind === "change-header") changes.push(action.change)
        return new Promise((resolve) => { answerSetting = (saved) => resolve(saved ? { kind: "applied" } : { kind: "notice", severity: "warning", message: "Refused" }) })
      },
    }, fakeSessionView({ get sessionId() { return current().sessionId }, compact: () => { compactions += 1; return new Promise<void>((resolve) => { answerCompaction = resolve }) } }))
    const globals = Object.entries({ document: root.ownerDocument, Node: MemoryElement }).map(([name, value]) => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name)
      Object.defineProperty(globalThis, name, { configurable: true, value })
      return { name, previous }
    })
    const [nested, setNested] = createSignal(false)
    const [place, setPlace] = createSignal<HeaderPlace>()
    const context: ClientContextValue = {
      ...fakeClient({ state: current, connection: scripted.reader, actions: owner, modules: WEB_MODULES }),
      openSheet: (sheet) => { opened.push(sheet) }, openSurface: (surface) => { opened.push(surface) },
      ...(layout === "phone" ? { stack: chatStack({ project: "Phone project", machine: "Phone machine" }) } : {}),
    }
    insert(root, createComponent(ClientContext.Provider, {
      value: context,
      get children() {
        return createComponent(ClientExtensionsProvider, { value: [{
          provide: (render) => render(), header: () => undefined, headerPlace: place, surface: () => undefined, input: () => undefined,
          coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
        }], get children() {
          return createComponent(Toolbar, { get nested() { return nested() }, wide: layout === "wide", rail: { collapsed: layout === "folded", toggle() {} } })
        } })
      },
    }))
    const project = withClass(root, "toolbar-project")
    // A narrow pane alone draws the project's line, which is at least as wide as its padding.
    if (project) project.properties.rectWidth = layout === "wide" || layout === "folded" ? 0 : 8
    const setBudget = (budget: BudgetSummary) => { setCurrent((value) => ({ ...value, budget })) }
    const readings = () => withClass(root, "toolbar-reading-list")?.children ?? []
    const shown = () => readings().filter((node) => !isOut(node))
    const more = () => withClass(root, "toolbar-more")
    const fire = (node: FixtureNode | undefined, handler: string, event: FixtureEvent = {}) => {
      const listener = node?.properties[handler]
      if (typeof listener !== "function") throw new TypeError(`No ${handler} on the control`)
      listener({ currentTarget: node, target: node, ...event })
    }
    /** The pointer events of one gesture on `node`, over a list whose entries are 100 wide. */
    const pointer = (node: FixtureNode, pointerType: string) => {
      const list = withClass(root, "toolbar-reading-list")
      const base = { pointerId: 1, pointerType, button: 0, clientY: 0 }
      for (const [index, entry] of readings().entries()) entry.getBoundingClientRect = () => ({ top: 0, bottom: 20, height: 20, width: 100, left: index * 100, right: index * 100 + 100 })
      return {
        down: (clientX: number) => { fire(node, "onPointerDown", { ...base, clientX }); fire(list, "onPointerDown", { ...base, clientX }) },
        move: (clientX: number) => fire(list, "onPointerMove", { ...base, clientX, buttons: 1 }),
        up: (clientX: number) => { fire(list, "onPointerUp", { ...base, clientX }); fire(node, "onClick", { detail: 1 }) },
      }
    }
    return {
      dispose() {
        dispose()
        for (const { name, previous } of globals) {
          if (previous) Object.defineProperty(globalThis, name, previous)
          else Reflect.deleteProperty(globalThis, name)
        }
      },
      opened, invoked, links, changes, pointer, readings, more, isOut,
      requests: scripted,
      setBudget, setNested,
      setPlace(next: HeaderPlace | undefined) { setPlace(next) },
      setFrame({ modules, ...fields }: Omit<Partial<ClientViewState>, "modules"> & { readonly modules?: Partial<ClientViewState["modules"]> }) {
        setCurrent((value) => ({ ...value, ...fields, modules: { ...value.modules, ...modules } }))
      },
      /** Lists 50 more chats before the open one. Returns how often a row's id was read since then. */
      countRowReads() {
        let reads = 0
        const counted = (id: string) => Object.defineProperty(fakeSessionSummary({ id, kind: "chat", title: id }), "id", { get: () => { reads += 1; return id } })
        const sessions = [...Array.from({ length: 50 }, (_, index) => counted(`other-${index}`)), counted("session-a")]
        setCurrent((value) => ({ ...value, sessions }))
        assert.ok(reads > 0, "the header finds its chat in the list")
        reads = 0
        return () => reads
      },
      setModules(moduleIds: EnabledModules) { setCurrent((value) => ({ ...value, ...withHeader(header, moduleIds) })) },
      setHeader(ids: readonly string[]) { setCurrent((value) => ({ ...value, ...withHeader(ids) })) },
      async answerSetting(saved: boolean) { answerSetting(saved); await settle() },
      /** Gives the name and the readings `width` to share. A character is 8 wide. */
      setRoom(width: number) {
        const fit = withClass(root, "toolbar-fit")
        if (fit) fit.properties.rectWidth = width
        resizeElements()
      },
      hidden: () => context.header.hidden[0](),
      reading: (label: string) => readings().find((node) => String(node.properties["aria-label"]).startsWith(label)),
      texts: () => shown().map((node) => node.children.map(textContent).filter(Boolean).join(" ")),
      order: (node: FixtureNode) => new Map(Object.entries(node.properties.style ?? {})).get("order"),
      click: (node: FixtureNode | undefined) => fire(node, "onClick", { detail: 1 }),
      press: (node: FixtureNode | undefined, key: string) => fire(node, "onKeyDown", { key, preventDefault() {}, stopPropagation() {} }),
      popoverOwner: () => withClass(root, "toolbar-readings"),
      moreRows: () => nodes(root).filter((node) => String(node.properties.class).split(" ").includes("toolbar-more-row")),
      setNeedsYou(...sessions: string[]) {
        const rows = sessions.map((sessionId) => ({ kind: "question" as const, sessionId, since: 1 }))
        setCurrent((value) => ({ ...value, needsYou: { rows, unread: new Set(), count: rows.length } }))
      },
      needs: () => withClass(root, "toolbar-needs"),
      agents: () => withClass(root, "toolbar-agents"),
      agentsTab: () => context.agentsTab.shown(),
      setLocation(executionCwd: string | undefined, git: ClientViewState["git"]) { setCurrent((value) => ({ ...value, executionCwd, git })) },
      mark: () => withClass(root, "session-mark"),
      titleText: () => withClass(root, "toolbar-title-text"),
      project: () => withClass(root, "toolbar-project-text"),
      location: () => withClass(root, layout === "phone" ? "toolbar-subtitle" : "toolbar-location"),
      locationText: () => {
        const location = withClass(root, layout === "phone" ? "toolbar-subtitle" : "toolbar-location")
        return location === undefined ? undefined : textContent(location)
      },
      /** Each place that shows the branch: the header, then the open details. */
      branches: () => nodes(root).filter((node, index, all) => node.properties.class === "toolbar-location-branch" || (node.tag === "dd" && textContent(all.slice(0, index).findLast(({ tag }) => tag === "dt") ?? root) === "Branch"))
        .map((node) => ({ node, text: textContent(node).trim(), title: node.properties.title, muted: new Map(Object.entries(node.properties.classList ?? {})).get("reading-muted") })),
      setSession(sessionId: string, budget: BudgetSummary = LOADING_BUDGET) { setCurrent((value) => ({ ...value, budget, sessionId })) },
      setUpdate(status: UpdateStatus) { setCurrent((value) => ({ ...value, update: { revision: 1, autoInstall: { persisted: true, forcedOff: false, effective: true }, status } })) },
      updateChip: () => withClass(root, "connection-update"),
      /** The update chip's words, or undefined while the toolbar shows no chip. */
      updateChipText: () => {
        const chip = withClass(root, "connection-update")
        return chip === undefined ? undefined : textContent(chip)
      },
      controls: () => nodes(root).filter((node) => node.tag === "button"),
      text: () => textContent(root),
      contextButton: () => withClass(root, "context-ring"),
      contextText: () => textContent(withClass(root, "context-ring") ?? root),
      popover: (label: string) => nodes(root).find((node) => node.properties["aria-label"] === label && node.properties.role === "dialog"),
      /** The text of each element under `node` that holds only text. */
      lines: (node: FixtureNode) => nodes(node).filter(({ tag, children }) => tag !== undefined && children.length > 0 && children.every((child) => child.tag === undefined)).map(textContent),
      /** A press that the whole page sees, such as one outside a popover. */
      pressOn: (target: FixtureNode = root) => { root.ownerDocument.dispatch("pointerdown", { target }) },
      /** The button of an open explanation that says `words`. */
      popoverButton: (words: string) => nodes(withClass(root, "toolbar-popover") ?? createElement("none")).find((node) => node.tag === "button" && textContent(node) === words),
      compactContext() {
        fire(nodes(root).find((node) => node.tag === "button" && textContent(node) === "Compact now"), "onClick")
      },
      compactions: () => compactions,
      async answerCompaction() {
        answerCompaction()
        await settle()
      },
      stableControl: () => withClass(root, "toolbar-rail"),
    }
  })
}

/** Mounts the toolbar over the real actions layer, wide or as the phone's
 *  chat screen, whose session holds every Close, Delete, and Rename until
 *  `release`. The panel starts them, so no session row is on screen. */
export function mountToolbarActing(layout: "wide" | "phone") {
  return createRoot((dispose) => {
    const idle = frame()
    const held: (() => void)[] = []
    const hold = () => new Promise<void>((resolve) => { held.push(resolve) })
    const owner = fakeClientActions({}, fakeSessionView({ sessionId: "session-a", workspace: { close: hold, remove: hold, rename: hold } }))
    const value: ClientContextValue = { ...fakeClient({ state: () => idle, actions: owner }), ...(layout === "phone" ? { stack: chatStack(undefined) } : {}) }
    const root = createElement("root")
    insert(root, createComponent(ClientContext.Provider, {
      value,
      get children() { return createComponent(Toolbar, { wide: layout === "wide" }) },
    }))
    return {
      actions: owner,
      dispose,
      release: async () => {
        for (const resolve of held.splice(0)) resolve()
        for (let index = 0; index < 12; index += 1) await Promise.resolve()
      },
      /** Whether the open chat's title reads working. */
      titleBusy: () => withClass(root, "toolbar-title")?.properties["aria-busy"] === true,
    }
  })
}
