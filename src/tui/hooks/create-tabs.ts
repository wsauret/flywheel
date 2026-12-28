import { UNTITLED_SESSION_TITLE } from "../../protocol/runtime/untitled-session.js"
import type { Accessor } from "solid-js"
import { createEffect, createMemo, mapArray } from "solid-js"
import { effectiveSessionShortTitle, type SessionCatalogRow } from "../../protocol/runtime/app-service-types.js"
import { isWorkingStatus } from "../../protocol/session/status-protocol-types.js"
import { isEmptyNewChat } from "./state/session-empty-state.js"
import type { TabPresentation } from "../components/chrome/tabs-bar.js"
import type { PlacedTarget, ProjectPlace } from "../terminal/terminal-places.js"
import type { ShellSignals } from "./state/shell-state.js"

export type TabInfo = TabPresentation & ({ readonly kind: "session" } | { readonly kind: "pending" })

/** A tab beside the tabs of the other projects. Its `id` names it in the whole terminal. */
export interface TerminalTab extends TabPresentation, PlacedTarget {}

interface TabsDeps {
  summariesById: Accessor<ReadonlyMap<string, SessionCatalogRow>>
  openSessionIds: Accessor<readonly string[]>
  signals: Pick<ShellSignals, "foregroundId" | "sessionShortTitle" | "statusView" | "chatMark" | "catalogReady">
}

interface TabStateDeps {
  sessions: Accessor<readonly SessionCatalogRow[]>
  signals: TabsDeps["signals"] & Pick<ShellSignals, "outputView" | "pendingDiscards">
  /** This project's part of the terminal's one tab list. */
  place: Pick<ProjectPlace, "target" | "targets" | "open" | "close">
}

export interface TabState {
  /** This project's tabs that a person sees and moves between: every open tab
   *  except a chat in `pendingDiscards`. */
  tabs: Accessor<readonly TabInfo[]>
  /** Every tab this project has, in order, including a chat whose discard
   *  waits on the runtime. Runner holds and composer claims follow it, so a
   *  chat the runtime keeps loses nothing. */
  openTabs: Accessor<readonly TabInfo[]>
  /** `title` names the tab until the catalog can. */
  openSessionTab(sessionId: string, title?: string): void
  closeSessionTab(sessionId: string): void
  openPendingTab(key: string): void
  removePendingTab(key: string): void
  hasPendingTab(key: string): boolean
  isTransientSessionTab(sessionId: string): boolean
}

/** The title of a tab whose chat no one can name yet. */
export const OPENING_TITLE = "Opening"

type LiveState = Pick<TabPresentation, "isBusy" | "mark">

function deriveLiveState(deps: TabsDeps, id: string): LiveState {
  return { isBusy: isWorkingStatus(deps.signals.statusView(id)), mark: deps.signals.chatMark(id) }
}

/** Tabs are the sessions this terminal explicitly opened. The catalog still
 *  supplies titles and live lifecycle metadata, but global runtime
 *  `active` state is not tab membership. Busy state is a status read, and
 *  the mark is a read of the project's waiting and unread sets. */
function createTabs(deps: TabsDeps): Accessor<readonly TabInfo[]> {
  const { summariesById } = deps

  // The chat in front keeps its tab before the catalog lists it.
  const tabIds = createMemo<readonly string[]>(() => {
    const fgId = deps.signals.foregroundId()
    const summaries = summariesById()
    return deps.openSessionIds().filter((id) => id === fgId || summaries.has(id))
  })

  const tabRows = mapArray(tabIds, (id) => {
    const liveState = createMemo(() => deriveLiveState(deps, id))
    const row = createMemo<TabInfo | undefined>(() => {
      const fgId = deps.signals.foregroundId()
      const liveShortTitle = deps.signals.sessionShortTitle()
      const isForeground = id === fgId
      const summary = summariesById().get(id)
      if (!summary) {
        if (!isForeground) return undefined
        return { kind: "session", id, title: liveShortTitle || (deps.signals.catalogReady() ? UNTITLED_SESSION_TITLE : OPENING_TITLE), isForeground: true, ...liveState() }
      }
      const title = effectiveSessionShortTitle(summary.title, isForeground ? liveShortTitle || summary.shortTitle : summary.shortTitle)
      return { kind: "session", id, title, isForeground, ...liveState() }
    })
    return row
  })

  const tabs = createMemo<readonly TabInfo[]>(() => {
    const list: TabInfo[] = []
    for (const tab of tabRows()) {
      const value = tab()
      if (value) list.push(value)
    }
    return list
  })
  return tabs
}

export function createTabState(deps: TabStateDeps): TabState {
  const { place } = deps
  const openSessionIds = createMemo(() => place.targets().flatMap((target) => target.kind === "session" ? [target.sessionId] : []))
  const summariesById = createMemo(() => new Map(deps.sessions().map((session) => [session.id, session])))
  const sessionTabs = createTabs({ summariesById, openSessionIds, signals: deps.signals })
  const openTabs = createMemo<readonly TabInfo[]>(() => {
    const durable = new Map(sessionTabs().map((tab) => [tab.id, tab]))
    const foreground = place.target()
    return place.targets().flatMap((target): readonly TabInfo[] => {
      if (target.kind === "pending") return [{ kind: "pending", id: target.key, title: OPENING_TITLE, isForeground: foreground?.kind === "pending" && foreground.key === target.key, isBusy: false }]
      const row = durable.get(target.sessionId)
      return row === undefined ? [] : [row]
    })
  })
  // A chat that another client deleted loses its tab here, once it is not in
  // front. A new chat has no row until its patch arrives, so only a chat that
  // had one counts as gone.
  const listed = new Set<string>()
  createEffect(() => {
    const summaries = summariesById()
    const front = deps.signals.foregroundId()
    for (const id of openSessionIds()) {
      if (summaries.has(id)) listed.add(id)
      else if (id !== front && listed.delete(id)) place.close(id)
    }
  })
  const tabs = createMemo<readonly TabInfo[]>(() => {
    const discarding = deps.signals.pendingDiscards()
    const open = openTabs()
    return discarding.size === 0 ? open : open.filter((tab) => !discarding.has(tab.id))
  })
  function isTransientSessionTab(sessionId: string): boolean {
    const row = deps.sessions().find((session) => session.id === sessionId)
    return isEmptyNewChat(row, deps.signals.outputView(sessionId))
  }

  return {
    tabs,
    openTabs,
    openSessionTab: (sessionId, title) => place.open({ kind: "session", sessionId }, title),
    closeSessionTab: place.close,
    openPendingTab: (key) => place.open({ kind: "pending", key }),
    removePendingTab: place.close,
    hasPendingTab: (key) => place.targets().some((target) => target.kind === "pending" && target.key === key),
    isTransientSessionTab,
  }
}
