import { createComponent, createRoot, createSignal } from "solid-js"
import type { FrontendEvent, SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { backgroundCursor, type BackgroundPatchPayload, type BackgroundWorkRow, type BackgroundWorkTarget } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { backgroundIndexState, createBackgroundIndexReadings, type HeldBackgroundIndex } from "../../../../../src/protocol/client/work/background-index.js"
import { ClientContext, ClientExtensionsProvider } from "../../client-context.js"
import type { WebModuleClient } from "../../../web-module-client.js"
import { WEB_MODULES } from "../../../modules.js"
import type { ModuleDomainViews } from "../../../client/domains/module-domain-views.js"
import type { RoleAssignmentView, RuntimeRoleAssignmentEntry } from "../../../../../src/protocol/auth/role-protocol-types.js"

import { createElement, insert, MemoryElement, nodes, textContent, type FixtureEvent } from "../../../test-support/render-ownership-host-fixture.js"
import { BackgroundSheet } from "./background-sheet.js"
import { fakeClient, fakeSessionView, fakeClientActions, fakeViewState } from "../../client-context-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import { outputCursor } from "../../../../../src/protocol/transcript/output-protocol-types.js"

const tick = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
}

/** Mounts the real agents list over a chat whose transcript has loaded
 *  no block, so every card the rows name is outside the loaded window. The
 *  chat's background index is followed and read before the sheet mounts, as
 *  the web client follows it from the chat's selection. */
export async function mountBackgroundSheet(rows: readonly BackgroundWorkRow[], stored: { [key: string]: string } = {}, moduleActions?: WebModuleClient["rowActions"]) {
  const queries: unknown[] = []
  const mutations: unknown[] = []
  const listeners = new Set<(event: FrontendEvent) => void>()
  const lanes = fakeLanes()
  /** The live output that each subagent's own session streams, and the sessions that no read answers. */
  const subagentText = new Map<string, { [id: string]: { content: string } }>()
  const unreadable = new Set<string>()
  let outputPosition = 1
  const connection = fakeRuntimeConnection({
    onQuery: (request) => { queries.push(request) },
    onDispatch: (mutation) => { mutations.push(mutation) },
    queries: {
      sessionBackgroundWork: () => ({ snapshotPosition: 1, rows }),
      outputWindow: async ({ sessionId }) => {
        const window = tailWindow([], { snapshotPosition: 1 })
        if (window.range.kind !== "ok") throw new Error("The tail window holds no range")
        if (!unreadable.has(sessionId)) return { ...window, range: { ...window.range, streamingToolText: subagentText.get(sessionId) ?? {} } }
        const { anchor, window: place } = window.range
        return { ...window, range: { kind: "unavailable", consistencyToken: null, anchor, window: place, unavailable: { title: "Unavailable", message: "the session is gone", diagnostic: "gone" } } }
      },
    },
    mutations: { "background.terminate": () => ({ ok: true }), "background.release": () => ({ ok: true }), "subagent.interrupt": () => ({ ok: true }), "subagent.resume": () => ({ ok: true }), "triggers.control": () => ({ ok: true }) },
  }, {
    ...lanes.client,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  let held: HeldBackgroundIndex | undefined
  // The chat in front, and the indexes of the chats that a test answers by itself.
  let shown: string | undefined = "chat"
  const others = new Map<string, HeldBackgroundIndex>()
  const streamingToolText: { [id: string]: { content: string } } = {}
  let liveReads = 0
  const roleListeners = new Map<string, (view: RoleAssignmentView | undefined) => void>()
  let pending: string | undefined
  let modules = fakeViewState().modules
  const viewState = () => fakeViewState({
    modules,
    ...(pending === undefined || shown !== "chat" ? {} : { pendingQuestion: {
      kind: "question", toolUseId: pending, timestamp: 1, questions: [{ question: pending, multiSelect: false, choices: [{ kind: "freeform", label: "Other" }] }],
    } }),
    roleAssignments: () => undefined,
    subscribeRoleAssignments: (id, listener) => { roleListeners.set(id, listener); return () => { roleListeners.delete(id) } },
    sessionId: shown, backgroundIndex: backgroundIndexState(shown === "chat" ? held : others.get(shown ?? "")), 
    streamingToolText: new Proxy({ ...streamingToolText }, { get: (text, id) => { liveReads += 1; return typeof id === "string" ? text[id] : undefined } }) })
  const [state, setState] = createSignal(viewState())
  /** The sessions whose admission an open menu follows. */
  const admissions = new Map<string, (row: SessionRow | undefined) => void>()
  const readings = createBackgroundIndexReadings({
    client: connection,
    admits: (sessionId) => sessionId === "chat",
    views: {
      get: () => held,
      set: (_sessionId, view) => { held = view },
      delete: () => { held = undefined },
      keys: () => held === undefined ? [] : ["chat"],
    },
    changed: () => setState(viewState()),
  })
  readings.ensure(["chat"])
  await tick()
  const readBeforeMount = queries.length
  let position = 1
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const landings: Array<readonly [string, string]> = []
    const marked: Array<string | undefined> = []
    const selected: Array<readonly [string, unknown]> = []
    const openedTargets: BackgroundWorkTarget[] = []
    const confirmations: Array<(confirmed: boolean) => void> = []
    const questions: string[] = []
    let closed = 0
    const element = Object.getOwnPropertyDescriptor(globalThis, "Element")
    Object.defineProperty(globalThis, "Element", { configurable: true, value: MemoryElement })
    Reflect.set(globalThis, "localStorage", {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => { stored[key] = value },
    })
    const attended: string[] = []
    const links: string[] = []
    const client = fakeClient({
      modules: WEB_MODULES,
      attendQuestion: (id) => { attended.push(id) },
      state,
      actions: fakeClientActions({
        canOpenExternal: true,
        openExternal(url) { links.push(url) },
        rereadBackground() {
          readings.retire("chat")
          readings.ensure(["chat"])
          setState(viewState())
        },
        async openAround(sessionId, entryId) { landings.push([sessionId, entryId]); return `block-${entryId}` },
        selectSession(sessionId, link) { selected.push([sessionId, link]) },
      }),
      connection,
      session: fakeSessionView({ workspace: { subscribeSessionDetail: (id, listener) => { admissions.set(id, listener); return () => { admissions.delete(id) } } } }),
      markBlock(blockId) { marked.push(blockId) },
      closeSheet() { closed += 1 },
      confirm(request) { questions.push(`${request.title} ${request.detail}`); return new Promise((resolve) => { confirmations.push(resolve) }) },
    })
    const extension: WebModuleClient = {
      provide: render => render(), header: () => undefined, surface: () => undefined, input: () => undefined, coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
      ...(moduleActions === undefined ? {} : { rowActions: moduleActions }),
      openTarget: target => { openedTargets.push(target); return true },
    }
    insert(root, createComponent(ClientContext.Provider, {
      value: client,
      get children() {
        return createComponent(ClientExtensionsProvider, { value: [extension], get children() { return createComponent(BackgroundSheet, {}) } })
      },
    }))

    const hasClass = (node: ReturnType<typeof createElement>, name: string) => String(node.properties.class).split(" ").includes(name)
    const allRows = () => nodes(root).filter((node) => hasClass(node, "agent-row") || hasClass(node, "command-row"))
    const titleOf = (row: ReturnType<typeof createElement>) => textContent(nodes(row).find((node) => hasClass(node, "agent-row-title")) ?? row)
    const rowOf = (label: string) => {
      const row = allRows().find((node) => titleOf(node) === label)
      if (!row) throw new Error(`Missing row: ${label}`)
      return row
    }
    const buttonOf = (scope: ReturnType<typeof createElement>, matches: (words: string) => boolean, name: string) => {
      const button = nodes(scope).find((node) => node.tag === "button" && (matches(textContent(node).trim()) || matches(String(node.properties["aria-label"]))))
      if (!button) throw new Error(`Missing button: ${name}`)
      return button
    }
    const partOf = (label: string, name: string) => {
      const part = nodes(rowOf(label)).find((node) => hasClass(node, name))
      if (!part) throw new Error(`No ${name} in ${label}`)
      return part
    }
    const shownPanel = () => {
      const panel = nodes(root).find((node) => node.properties.role === "tabpanel" && node.properties.hidden !== true) ?? root
      return nodes(panel).find((node) => hasClass(node, "agents-groups")) ?? panel
    }
    return {
      dispose(): void {
        disposeRoot()
        readings.dispose()
        Reflect.deleteProperty(globalThis, "localStorage")
        if (element) Object.defineProperty(globalThis, "Element", element)
        else Reflect.deleteProperty(globalThis, "Element")
      },
      ready: tick,
      publish(views: Partial<ModuleDomainViews>) { modules = { ...modules, ...views }; setState(viewState()) },
      attended, links,
      ask(question?: string) { pending = question; setState(viewState()) },
      listed: () => client.surface("background")?.listed?.(),
      button: (label: string) => buttonOf(root, words => words.startsWith(label), label),
      row: rowOf,
      stream(id: string, content: string) {
        streamingToolText[id] = { content }
        setState(viewState())
      },
      /** A subagent's session streams the output of its command `id`, which reaches a client that watches it. */
      streamOf(sessionId: string, id: string, content: string) {
        subagentText.set(sessionId, { ...subagentText.get(sessionId), [id]: { content } })
        if (!lanes.watching(sessionId)) return
        outputPosition += 1
        for (const listener of listeners) listener({ type: "patch", patch: { cursor: outputCursor(sessionId), position: outputPosition, prevPosition: outputPosition - 1, payload: { kind: "output.delta", delta: { blocks: [], streamingToolTextOps: [{ kind: "set", toolUseId: id, entry: { content } }] } } } })
      },
      watching: lanes.watching,
      /** Whether a read of the session's transcript answers that it is unavailable. */
      unreadable,
      /** How often a row reads the output of the shown chat. */
      liveReads: () => liveReads,
      elements: () => nodes(root),
      /** Publishes the model that serves a child's session now. */
      serve(sessionId: string, selection: RuntimeRoleAssignmentEntry): void {
        roleListeners.get(sessionId)?.({ assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection } })
      },
      /** Publishes one row patch of the chat's index. */
      patch(payload: BackgroundPatchPayload): void {
        position += 1
        for (const listener of listeners) listener({ type: "patch", patch: { cursor: backgroundCursor("chat"), position, prevPosition: position - 1, payload } })
      },
      /** The connection comes back on a new lane, and the page reads the index again. */
      reconnect: () => { lanes.open() },
      text: () => textContent(root),
      /** The tab in front as it reads top to bottom: a heading with its count, a control, or a row under the rails that lead to it. */
      outline: () => shownPanel().children.map((line) => hasClass(line, "agent-row") || hasClass(line, "command-row")
        ? [...nodes(line).filter((node) => hasClass(node, "agent-rail")).map((node) => String(node.properties["data-rail"])), titleOf(line)].join(" > ")
        : `[${textContent(line)}]`),
      detail: (label: string) => textContent(partOf(label, "agent-row-detail")),
      mark: (label: string) => partOf(label, "work-mark").properties["data-mark"],
      part: partOf,
      tab: (label: string) => { buttonOf(root, (words) => words.startsWith(label), label).click() },
      tabs: () => nodes(root).filter((node) => node.properties.role === "tab").map((node) => `${textContent(node)}${node.properties["aria-selected"] === true ? " (shown)" : ""}`),
      body: () => {
        const body = nodes(root).find((node) => hasClass(node, "sheet-body"))
        if (!body) throw new Error("No body")
        return body
      },
      /** The person scrolls the tab in front. */
      scroll(top: number) {
        const body = nodes(root).find((node) => hasClass(node, "sheet-body"))
        const heard = body?.properties.onScroll
        if (body === undefined || typeof heard !== "function") throw new Error("Nothing scrolls")
        body.scrollTop = top
        heard()
      },
      questions: () => questions,
      admitted: () => [...admissions.keys()],
      /** The runtime says what it admits on a child whose menu is open. */
      admit(id: string, admittedActions: readonly ("subagent.interrupt" | "subagent.resume")[]) {
        // SAFETY: the menu reads only the kind and the admitted actions of a row.
        // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a partial row stands in for the runtime's
        admissions.get(id)?.({ id, kind: "subagent", admittedActions } as SessionRow)
      },
      /** The words of the open menu, with those that wait on the runtime marked. */
      menu: () => nodes(root).filter((node) => node.properties.role === "menuitem").map((node) => `${String(node.properties["aria-label"])}${node.properties["aria-disabled"] === true ? " (waits)" : ""}`),
      pressRow(label: string, type: string, event: FixtureEvent = {}) { partOf(label, "agent-row-head").dispatch(type, { target: partOf(label, "agent-row-open"), preventDefault() {}, ...event }) },
      /** The reads made before the sheet mounted, when the chat was followed. */
      queriesBeforeMount: () => queries.slice(0, readBeforeMount),
      /** The reads made since the sheet mounted. */
      queriesSinceMount: () => queries.slice(readBeforeMount),
      mutations: () => mutations,
      landings: () => landings,
      marked: () => marked,
      selected: () => selected,
      openedTargets: () => openedTargets,
      closed: () => closed,
      stored: () => stored,
      /** Another chat comes to the front, whose index no read has answered yet. */
      show(sessionId: string | undefined) { shown = sessionId; setState(viewState()) },
      answer(sessionId: string, answered: readonly BackgroundWorkRow[]) { others.set(sessionId, { status: "ready", rows: answered }); setState(viewState()) },
      open(label: string): void { partOf(label, "agent-row-open").click() },
      end: (label: string) => partOf(label, "agent-row-end"),
      click(label: string, within?: string): void {
        buttonOf(within === undefined ? root : rowOf(within), (words) => words === label, label).click()
      },
      settleConfirmation(confirmed: boolean): void {
        const settle = confirmations.shift()
        if (!settle) throw new Error("No pending confirmation")
        settle(confirmed)
      },
    }
  })
}
