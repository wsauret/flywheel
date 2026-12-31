import { createComponent, createRoot, createSignal, Show, type Component } from "solid-js"
import { Schema } from "effect"
import { AccountTargetSchema } from "../../../../../src/protocol/client/projects/account-target.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { hold, IDLE, READING } from "../../../../../src/protocol/runtime/reading.js"
import { statusView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import type { FrontendEvent, FrontendMutation, FrontendOutputBlock, RuntimeQuery, SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { outputCursor } from "../../../../../src/protocol/transcript/output-protocol-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { createElement, insert, MemoryElement, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { ClientContext, type ClientContextValue } from "../../client-context.js"
import { keepRowFocus } from "../../controls/row-focus.js"
import { fakeClient, fakeClientActions, fakeSessionView, fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../client-context-fixture.js"
import type { AccountTarget } from "../../../host.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { createAccountPins } from "../../../client/session/account/account-pins.js"
import { createProjectOpening } from "../../../client/session/account/project-opening.js"
import { SessionRail } from "../session-rail.js"
import { SessionsScreen } from "../sessions-screen.js"
import { SessionList } from "../session-list.js"
import { SessionsSheet } from "../sessions-sheet.js"
import { useSessionActions } from "../session-actions.js"

export function mountPreview(row: SessionRow, fromSheet = false, surface?: "rail" | "screen" | "sheet", attached = true, steps?: FrontendOutputBlock[], connectPreview?: ClientContextValue["connectPreview"]) {
  return createRoot((dispose) => {
    const lanes = fakeLanes()
    let position = 0
    let failure: string | undefined
    const reads: RuntimeQuery[] = []
    const writes: FrontendMutation[] = []
    const selected: string[] = []
    const marked: string[] = []
    const listeners = new Set<(event: FrontendEvent) => void>()
    const content = `Last reply in ${row.id}`
    const connection = fakeRuntimeConnection({
      // The list beside a preview brings the message index current, which is no read of the preview.
      onQuery: (query) => { if (query.type !== "chatSearch") reads.push(query) },
      onDispatch: (mutation) => { writes.push(mutation) },
      queries: {
        outputWindow: ({ request }) => {
          if (failure !== undefined) return Promise.reject(new Error(failure))
          if (!steps) return tailWindow([
            { kind: "thinking", id: "thought", content: `Check sk-${"a".repeat(50)}`, status: "completed", timestamp: 1 },
            { kind: "text", id: "last", content, timestamp: 1 },
          ], { startBlockIndex: 3 })
          const start = Math.max(0, steps.length - 32)
          // Each answer holds fresh objects, as one decoded from the wire does.
          const window = tailWindow(structuredClone(steps.slice(start)), { startBlockIndex: start, snapshotPosition: position })
          const { anchor } = request.range
          if (anchor.kind !== "residentSpan" || window.range.kind !== "ok") return window
          return { ...window, range: { ...window.range, anchor, membership: window.range.blocks.map((block, offset) => ({ blockId: blockIdentity(block), index: start + offset })) } }
        },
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
    const [sessions, setSessions] = createSignal(["front", row.id].map((id) => fakeSessionSummary({
      id, title: id, shortTitle: `Tab ${id}`, kind: "chat",
      ...(id === row.id && row.diffStats ? { diffStats: row.diffStats } : {}),
    })))
    const view = fakeViewState({
      sessionId: "front",
      ...(attached ? { stage: "ready" as const, projectRoot: "/scratch/local" } : {}),
      settings: fakePanelSettings(),
      subscribeStatus(id, listener) {
        if (id !== row.id) throw new Error(id)
        status = listener
        listener(statusView("thinking"))
        return () => { status = undefined }
      },
    })
    const baselineListeners = lanes.listeners
    const opened: [string, AccountTarget][] = []
    const forgotten: string[] = []
    const colors: [string, number][] = []
    const reports: string[] = []
    const [search, setSearch] = createSignal<string>()
    let failOpen = false
    const [projects, setProjects] = createSignal<readonly FeedProjectChats[]>([])
    const client = fakeClient({
      ...(surface === undefined ? {} : { account: {
        needsYou: () => 0, search, setSearch, ...createProjectOpening(),
        projects, ready: () => true, reading: () => projects().length === 0 ? hold(IDLE, "machine", READING) : currentHeld(projects()), retry() {},
        ...createAccountPins("machine"),
        host: {
          machineName: "Studio", machineId: "machine", projectId: "local",
          connect: async () => {},
          async open(project: string, target: AccountTarget) {
            opened.push([project, Schema.decodeUnknownSync(AccountTargetSchema)(target)])
            if (failOpen) {
              failOpen = false
              throw new Error("unavailable")
            }
          },
          async forget(project: string) { forgotten.push(project); return "removed" as const },
          async setProjectColor(project: string, slot: number) { colors.push([project, slot]) },
        },
      } }),
      connectPreview,
      report: (_, message) => { reports.push(message) },
      connection, state: () => ({ ...view, sessions: sessions() }),
      openLocalSheet: component => { setOrigin(false); setSheet(() => component) },
      closeSheet: () => { setSheet(undefined); setOrigin(false) },
      session: fakeSessionView({ workspace: {
        sessionDetail: (id) => id === row.id ? row : undefined,
        subscribeSessionDetail(id, listener) {
          if (id !== row.id) throw new Error(id)
          detail = listener
          return () => { detail = undefined }
        },
      } }),
      actions: fakeClientActions({
        selectSession: id => { selected.push(id) },
        markUnread: id => { marked.push(id) },
      }),
    })
    const root = createElement("root")
    function List() {
      const actions = useSessionActions()
      return <>
        {surface === "rail" ? <SessionRail /> : surface === "screen" ? <SessionsScreen /> : fromSheet ? <Show when={origin()}><SessionsSheet /></Show> :
          <SessionList sessions={sessions()} needsYou={view.needsYou} turns={undefined} errors={[]} selected="front" shown={shown()} actions={actions} />}
        <Show when={sheet()} keyed>{Surface => <Surface />}</Show>
      </>
    }
    insert(root, <div ref={keepRowFocus}>{createComponent(ClientContext.Provider, { value: client, get children() { return <List /> } })}</div>)
    const away = () => nodes(root).find(node => node.dataset.session === row.id)!
    const element: ReturnType<typeof createElement> | undefined = away()
    if (element) {
      const tray = element.children.find(node => node.properties.class === "session-row-actions")!
      // The memory renderer does not lay out the tray that a swipe measures.
      Object.assign(tray, { offsetWidth: 320 })
      const query = element.querySelector
      element.querySelector = selector => selector === ".session-row-actions" ? tray : query(selector)
    }
    return {
      /** Waits until the page's focus owner has seen the last change. */
      settle: () => Bun.sleep(1),
      failNextOpen() { failOpen = true },
      /** Every transcript read fails for this reason until it is undefined. */
      failReads(reason: string | undefined) { failure = reason },
      dispose, setShown, setProjects, opened, forgotten, colors, reports, reads, writes, selected, marked, lanes,
      elements: () => nodes(root), text: () => textContent(root),
      sheet: () => nodes(root).findLast(node => node.properties.role === "dialog"),
      row: away,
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
      /** A new step of a preview over `steps`, as live output delivers it. */
      step(block: FrontendOutputBlock) {
        const index = steps!.push(block) - 1
        position += 1
        for (const listener of listeners) listener({ type: "patch", patch: {
          cursor: outputCursor(row.id), position, prevPosition: position - 1,
          payload: { kind: "output.delta", delta: { visibleMessageCount: index + 1, blocks: [{ kind: "insert", index, blockId: blockIdentity(block), block }] } },
        } })
      },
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
