import { createComponent, createRoot, createSignal } from "solid-js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { statusView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import type { FrontendEvent, FrontendMutation, RuntimeQuery, SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { outputCursor } from "../../../../../src/protocol/transcript/output-protocol-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../client-context-fixture.js"
import { SessionList } from "../session-list.js"
import { useSessionActions } from "../session-actions.js"
import { createResidentHolds } from "../../../client/session/residents/session-holds.js"

export function mountPreview(row: SessionRow, withTabs = false) {
  return createRoot((dispose) => {
    const lanes = fakeLanes()
    const reads: RuntimeQuery[] = []
    const writes: FrontendMutation[] = []
    const selected: string[] = []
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
    const [sessions, setSessions] = createSignal(["front", row.id].map((id) => fakeSessionSummary({ id, title: id, kind: "chat" })))
    const view = fakeViewState({
      sessionId: "front",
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
      selected: () => current, created: () => false, passiveDetails: () => [],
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
      connection, state: () => view,
      sessionDetails: {
        get: (id) => id === row.id ? row : undefined,
        subscribe(id, listener) {
          if (id !== row.id) throw new Error(id)
          detail = listener
          return () => { detail = undefined }
        },
      },
      actions: fakeClientActions({ selectSession: (id) => { selected.push(id) } }),
    })
    const root = createElement("root")
    function List() {
      const actions = { ...useSessionActions(), places: holds.places }
      return <SessionList sessions={sessions()} needsYou={view.needsYou} turns={undefined} errors={[]} selected="front" shown={shown()} actions={actions} />
    }
    insert(root, createComponent(ClientContext.Provider, { value: client, get children() { return <List /> } }))
    return {
      dispose() { dispose(); holds.dispose() }, setShown, reads, writes, selected, lanes, current: () => current,
      elements: () => nodes(root), text: () => textContent(root),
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
