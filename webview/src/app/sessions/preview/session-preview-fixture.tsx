import { createComponent, createRoot, createSignal, Show, type Component } from "solid-js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { statusView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import type { FrontendEvent, FrontendMutation, RuntimeQuery, SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { outputCursor } from "../../../../../src/protocol/transcript/output-protocol-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { createElement, insert, MemoryElement, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../client-context-fixture.js"
import { SessionList } from "../session-list.js"
import { SessionsSheet } from "../sessions-sheet.js"
import { useSessionActions } from "../session-actions.js"
import type { ClientViewState } from "../../../client/session/view-state.js"
import { createResidentHolds } from "../../../client/session/residents/session-holds.js"

export function mountPreview(row: SessionRow, withTabs = false, fromSheet = false, frame: Partial<ClientViewState> = {}) {
  return createRoot((dispose) => {
    const lanes = fakeLanes()
    const reads: RuntimeQuery[] = []
    const writes: FrontendMutation[] = []
    const selected: string[] = []
    const marked: string[] = []
    const listeners = new Set<(event: FrontendEvent) => void>()
    const content = `Last reply in ${row.id}`
    const connection = fakeRuntimeConnection({
      onQuery: (query) => { reads.push(query) },
      onDispatch: (mutation) => { writes.push(mutation) },
      queries: {
        outputWindow: () => tailWindow([
          { kind: "thinking", id: "thought", content: `Check sk-${"a".repeat(50)}`, status: "completed", timestamp: 1 },
          { kind: "text", id: "last", content, timestamp: 1 },
        ], { startBlockIndex: 3 }),
      },
      mutations: {
        "chat.interrupt": () => ({ ok: true }), "chat.resume": () => ({ ok: true }),
        "session.close": () => ({ ok: true }), "session.release": () => ({ ok: true }), "session.activate": () => ({ ok: true }),
      },
    }, { ...lanes.client, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } })
    let detail: ((row: SessionRow) => void) | undefined
    let status: ((view: StatusView) => void) | undefined
    const [shown, setShown] = createSignal(true)
    const [sheet, setSheet] = createSignal<Component>()
    const [origin, setOrigin] = createSignal(fromSheet)
    const [sessions, setSessions] = createSignal(["front", row.id].map((id) => fakeSessionSummary({ id, title: id, subtitle: `About ${id}`, kind: "chat" })))
    const view = fakeViewState({
      sessionId: "front",
      ...frame,
      settings: fakePanelSettings(),
      subscribeStatus(id, listener) {
        if (id !== row.id) throw new Error(id)
        status = listener
        listener(statusView("thinking"))
        return () => { status = undefined }
      },
    })
    let current: string | undefined = "front"
    const ids = () => sessions().map((session) => session.id)
    const holds = createResidentHolds({
      connection,
      initialPlaces: withTabs ? ids() : [],
      selected: () => current, chatInFront: () => current, created: () => false, passiveDetails: () => [],
      listed: () => true, known: () => true, rowOf: () => undefined, focusReady: async () => {},
      residents: {
        ids, awake: ids, evict() {}, onAwakeChange: () => () => {},
        get: (id) => id === row.id ? { transcript: { view: { visibleMessageCount: 0 } } } : undefined,
      },
      children: { retainChains() {}, lost: () => undefined, root: (id) => id },
      show: (id) => { current = id },
    })
    if (withTabs) {
      holds.places.drafts.set(row.id, { text: "Not sent", attachments: [] })
      holds.sync()
    }
    const baselineListeners = lanes.listeners
    const client = fakeClient({
      connection, state: () => ({ ...view, sessions: sessions() }),
      openLocalSheet: component => { setOrigin(false); setSheet(() => component) },
      closeSheet: () => { setSheet(undefined); setOrigin(false) },
      sessionDetails: {
        get: (id) => id === row.id ? row : undefined,
        subscribe(id, listener) {
          if (id !== row.id) throw new Error(id)
          detail = listener
          return () => { detail = undefined }
        },
      },
      actions: fakeClientActions({
        selectSession: id => { selected.push(id) },
        markUnread: id => { marked.push(id) },
      }),
    })
    const root = createElement("root")
    function List() {
      const actions = { ...useSessionActions(), places: holds.places }
      return <>
        {fromSheet ? <Show when={origin()}><SessionsSheet /></Show> :
          <SessionList sessions={sessions()} needsYou={view.needsYou} turns={undefined} errors={[]} selected="front" shown={shown()} actions={actions} />}
        <Show when={sheet()} keyed>{Surface => <Surface />}</Show>
      </>
    }
    insert(root, createComponent(ClientContext.Provider, { value: client, get children() { return <List /> } }))
    const away = nodes(root).find(node => node.dataset.session === row.id)!
    const tray = away.children.find(node => node.properties.class === "session-row-actions")!
    // The memory renderer does not lay out the tray that a swipe measures.
    Object.assign(tray, { offsetWidth: 320 })
    const query = away.querySelector
    away.querySelector = selector => selector === ".session-row-actions" ? tray : query(selector)
    return {
      dispose() { dispose(); holds.dispose() }, setShown, reads, writes, selected, marked, lanes, current: () => current,
      elements: () => nodes(root), text: () => textContent(root),
      sheet: () => nodes(root).findLast(node => node.properties.role === "dialog"),
      row: () => away,
      gesture(type: string, dx = 0, dy = 0) {
        const list = nodes(root).find(node => node.properties.class === "session-list")!
        const target = nodes(root).find(node => node.properties.class === "session-row-body" && node.parent?.dataset.session === row.id)!
        const original = globalThis.Element
        let prevented = false
        Reflect.set(globalThis, "Element", MemoryElement)
        try {
          list.dispatch(type, {
            target, touches: [{ clientX: 100 + dx, clientY: 100 + dy }], timeStamp: Date.now(),
            preventDefault() { prevented = true }, stopPropagation() {},
          })
        } finally {
          if (original) Reflect.set(globalThis, "Element", original)
          else Reflect.deleteProperty(globalThis, "Element")
        }
        return prevented
      },
      listeners: () => [lanes.listeners - baselineListeners, !!detail, !!status],
      append(text: string) {
        for (const listener of listeners) listener({ type: "patch", patch: {
          cursor: outputCursor(row.id), position: 1, prevPosition: 0,
          payload: { kind: "output.delta", delta: { visibleMessageCount: 1, blocks: [{ kind: "append-content", index: 4, blockId: "text:last", contentOffset: content.length, text }] } },
        } })
      },
      update(next: SessionRow) {
        setSessions((rows) => rows.map((session) => ({ ...session })))
        detail?.(next)
        status?.(statusView("idle"))
      },
    }
  })
}
