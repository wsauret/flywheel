/** Tests for tab hooks: tab rows come from this project's part of the terminal's tab list,
 * while busy comes from the status cache and the mark comes from the
 * project's waiting and unread sets -- the sole mark authority, never the
 * transcript. */

import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { createTabState } from "../../../../src/tui/hooks/create-tabs.js"
import type { OutputView } from "../../../../src/protocol/transcript/output-protocol-types.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import type { ChatMark } from "../../../../src/tui/components/notices/chat-marks.js"
import { createTerminalPlaces } from "../../../../src/tui/terminal/terminal-places.js"
import { chat, onePlace, opening, placed } from "../../../helpers/terminal-places.js"

type Status = Pick<StatusView, "activity" | "activeSubagentCount" | "waitingOnBackgroundWork">
interface StatusesById { [id: string]: Status }

type LoadingCatalogRow = Extract<SessionCatalogRow, { readonly totalsLoading: true }>

function catalogRow(overrides: Partial<Omit<LoadingCatalogRow, "totalsLoading">> & { id: string }): SessionCatalogRow {
  return {
    kind: "chat",
    title: overrides.id,
    lifecycleState: "active",
    notices: [],
    inputMode: { kind: "chat" },
    executionCwd: "/workspace",
    lastUpdated: "2026-01-01T00:00:00.000Z",
    totalsLoading: true,
    ...overrides,
  }
}

function makeSignals(
  chatMark: (id: string) => ChatMark | undefined = () => undefined,
  statusView: (id: string) => Status | undefined = () => undefined,
  outputView: (id: string) => OutputView | undefined = () => undefined,
) {
  const { place } = onePlace()
  const foregroundId = () => { const target = place.target(); return target?.kind === "session" ? target.sessionId : undefined }
  const setForegroundId = (id: string) => { place.setTarget(chat(id)) }
  const [sessionShortTitle, setSessionShortTitle] = createSignal("")
  return { place, foregroundId, setForegroundId, catalogReady: () => true, sessionShortTitle, setSessionShortTitle, chatMark, statusView: (id: string): StatusView | undefined => {
    const status = statusView(id)
    return status ? { activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected", activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], startedAt: 0, streamingStartedAt: null, accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [], ...status } : undefined
  }, outputView, pendingDiscards: (): ReadonlySet<string> => new Set() }
}

/** Opens each id as a session tab, in order, the way the shell opens them. */
function openTabs(deps: { sessions: () => readonly SessionCatalogRow[]; openSessionIds: readonly string[]; signals: ReturnType<typeof makeSignals> }) {
  const state = createTabState({ sessions: deps.sessions, signals: deps.signals, place: deps.signals.place })
  for (const id of deps.openSessionIds) state.openSessionTab(id)
  return state.tabs
}

describe("createTabState", () => {
  it("pending tabs share the tab list but never read runtime session state", () => {
    createRoot((dispose) => {
      const reads: string[] = []
      const signals = makeSignals(undefined, (id) => { reads.push(id); return undefined })
      const state = createTabState({ sessions: () => [catalogRow({ id: "durable" })], signals, place: signals.place })
      state.openSessionTab("durable")
      state.openPendingTab("private")
      signals.place.setTarget({ kind: "pending", key: "private" })
      expect(state.tabs().map((tab) => [tab.kind, tab.id, tab.isForeground])).toEqual([
        ["session", "durable", false], ["pending", "private", true],
      ])
      expect(reads).not.toContain("private")
      state.removePendingTab("private")
      expect(state.hasPendingTab("private")).toBe(false)
      expect(state.tabs().map((tab) => tab.id)).toEqual(["durable"])
      dispose()
    })
  })
  it("keeps busy state independent of chat marks when a question clears and background work starts", () => {
    createRoot((dispose) => {
      const [marks, setMarks] = createSignal<ReadonlyMap<string, ChatMark>>(new Map([["a", "unread"], ["b", "question"], ["c", "stopped"]]))
      const [statuses, setStatuses] = createStore<StatusesById>({})
      setStatuses("a", { activity: "generating", activeSubagentCount: 0, waitingOnBackgroundWork: false })
      setStatuses("b", { activity: "awaiting_user", activeSubagentCount: 0, waitingOnBackgroundWork: false })

      const tabs = openTabs({
        sessions: () => [catalogRow({ id: "a" }), catalogRow({ id: "b" }), catalogRow({ id: "c" })],
        openSessionIds: ["a", "b", "c"],
        signals: makeSignals((id) => marks().get(id), (id) => statuses[id]),
      })

      // A working chat with unread messages keeps its place and its busy state.
      expect(tabs().map((t) => [t.id, t.isBusy, t.mark])).toEqual([
        ["a", true, "unread"],
        ["b", false, "question"],
        ["c", false, "stopped"],
      ])
      setMarks(new Map())
      setStatuses("a", { activity: "idle", activeSubagentCount: 1, waitingOnBackgroundWork: false })
      setStatuses("b", { activity: "idle", activeSubagentCount: 0, waitingOnBackgroundWork: false })
      setStatuses("c", { activity: "idle", activeSubagentCount: 0, waitingOnBackgroundWork: true })
      expect(tabs().map((t) => [t.id, t.isBusy, t.mark])).toEqual([
        ["a", true, undefined],
        ["b", false, undefined],
        ["c", true, undefined],
      ])
      dispose()
    })
  })

  it("uses local open-tab order and ignores globally active unopened sessions", () => {
    createRoot((dispose) => {
      const signals = makeSignals()
      signals.setSessionShortTitle("Foreground Flow")
      const [oldTitle, setOldTitle] = createSignal(catalogRow({ id: "old", title: "Original description", lifecycleState: "inactive" }))
      const tabs = openTabs({
        sessions: () => [
          catalogRow({ id: "chat", title: "Chat Title", shortTitle: "Chat" }),
          oldTitle(),
          catalogRow({ id: "global-active", title: "Other Runtime Tab" }),
          catalogRow({ id: "wf", title: "Foreground Chat", shortTitle: "Flow" }),
        ],
        openSessionIds: ["old", "chat", "wf"],
        signals,
      })
      signals.setForegroundId("wf")

      expect(tabs().map((t) => [t.id, t.title, t.isForeground])).toEqual([
        ["old", "Original", false],
        ["chat", "Chat", false],
        ["wf", "Foreground Flow", true],
      ])
      setOldTitle(catalogRow({ id: "old", title: "Edited description", shortTitle: "Original descr", lifecycleState: "inactive" }))
      expect(tabs().find((tab) => tab.id === "old")?.title).toBe("Original descr")
      dispose()
    })
  })

  it("hides a tab whose discard waits on the runtime and restores it in place, while tab membership keeps it", () => {
    createRoot((dispose) => {
      const [pendingDiscards, setPendingDiscards] = createSignal<ReadonlySet<string>>(new Set())
      const signals = { ...makeSignals(), pendingDiscards }
      const state = createTabState({
        sessions: () => [catalogRow({ id: "left" }), catalogRow({ id: "blank", title: "New session" }), catalogRow({ id: "spare", title: "New session" }), catalogRow({ id: "pong" })],
        signals,
        place: signals.place,
      })
      for (const id of ["left", "blank", "spare", "pong"]) state.openSessionTab(id)
      signals.setForegroundId("pong")
      state.openPendingTab("opening")
      const ids = (tabs: readonly { readonly id: string }[]) => tabs.map((tab) => tab.id)

      setPendingDiscards(new Set(["blank"]))
      expect(ids(state.tabs())).toEqual(["left", "spare", "pong", "opening"])
      expect(ids(state.openTabs())).toEqual(["left", "blank", "spare", "pong", "opening"])

      setPendingDiscards(new Set<string>())
      expect(ids(state.tabs())).toEqual(["left", "blank", "spare", "pong", "opening"])
      expect(state.tabs().find((tab) => tab.id === "blank")?.isForeground).toBe(false)
      dispose()
    })
  })

  it("synthesizes a foreground tab while a newly dispatched session awaits its added patch", () => {
    createRoot((dispose) => {
      const signals = makeSignals()
      signals.setForegroundId("pending-fg")
      const tabs = openTabs({ sessions: () => [], openSessionIds: [], signals })

      expect(tabs()).toEqual([{
        kind: "session",
        id: "pending-fg",
        title: "New session",
        isForeground: true,
        isBusy: false,
      }])
      dispose()
    })
  })

  it("finds a deleted chat's tab without a pass over the catalog for each tab that opens", () => {
    const rowsPerCatalog = 200
    let idReads = 0
    const row = (id: string): SessionCatalogRow => Object.defineProperty(catalogRow({ id }), "id", { enumerable: true, get: () => { idReads += 1; return id } })
    const { front, behind, setRows, dispose } = createRoot((disposeRoot) => {
      const terminal = createTerminalPlaces({ front: placed(chat("front"), "/scratch/front"), tabs: [placed(chat("chat-0"), "/scratch/behind"), placed(chat("chat-1"), "/scratch/behind")] })
      const place = terminal.placeOf("/scratch/behind")
      const [sessions, setSessions] = createSignal<readonly SessionCatalogRow[]>(Array.from({ length: rowsPerCatalog }, (_, index) => row(`chat-${index}`)))
      createTabState({ sessions, signals: { ...makeSignals(), foregroundId: () => undefined }, place })
      return { front: terminal.placeOf("/scratch/front"), behind: place, setRows: setSessions, dispose: disposeRoot }
    })

    idReads = 0
    for (let step = 0; step < 5; step++) {
      front.open(opening(`next-${step}`))
      front.setTarget(chat(`new-${step}`))
      front.close(`next-${step}`)
      behind.open(chat(`chat-${step + 2}`))
    }
    expect(idReads).toBe(0)

    setRows((rows) => rows.slice(1))
    expect(behind.targets()[0]).toEqual(chat("chat-1"))
    dispose()
  })

  it("detects transient empty chat tabs from the live catalog and output cache", () => {
    createRoot((dispose) => {
      const outputView = (id: string): OutputView | undefined => ({
        blocks: id === "chat-with-output" ? [{ kind: "system", id: "block-1", message: "hello", level: "info", timestamp: 0 }] : [],
        streamingToolText: {},
      })
      const signals = makeSignals(undefined, undefined, outputView)
      const tabState = createTabState({
        sessions: () => [
          catalogRow({ id: "empty-chat", title: "New session" }),
          catalogRow({ id: "chat-with-output", title: "New session" }),
          catalogRow({ id: "renamed-chat", title: "Renamed" }),
        ],
        signals,
        place: signals.place,
      })

      expect(tabState.isTransientSessionTab("empty-chat")).toBe(true)
      expect(tabState.isTransientSessionTab("chat-with-output")).toBe(false)
      expect(tabState.isTransientSessionTab("renamed-chat")).toBe(false)
      expect(tabState.isTransientSessionTab("workflow")).toBe(false)
      dispose()
    })
  })
})
