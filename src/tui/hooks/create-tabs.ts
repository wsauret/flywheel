import { UNTITLED_SESSION_TITLE } from "../../protocol/runtime/untitled-session.js"
import type { Accessor } from "solid-js"
import { createMemo, createSignal, mapArray } from "solid-js"
import { effectiveSessionShortTitle, type SessionCatalogRow } from "../../protocol/runtime/app-service-types.js"
import { isWorkingStatus } from "../../protocol/session/status-protocol-types.js"
import { isEmptyNewChat } from "./state/session-empty-state.js"
import type { TabPresentation } from "../components/chrome/tabs-bar.js"
import type { ForegroundTarget, ShellSignals } from "./state/shell-state.js"

export type TabInfo = TabPresentation & ({ readonly kind: "session" } | { readonly kind: "pending" })

interface TabsDeps {
  sessions: Accessor<readonly SessionCatalogRow[]>
  openSessionIds: Accessor<readonly string[]>
  signals: Pick<ShellSignals, "foregroundId" | "sessionShortTitle" | "statusView" | "chatMark">
}

interface TabStateDeps {
  sessions: Accessor<readonly SessionCatalogRow[]>
  signals: TabsDeps["signals"] & Pick<ShellSignals, "outputView" | "foregroundTarget" | "pendingDiscards">
}

export interface TabState {
  /** The tabs a person sees and moves between: every open tab except a chat
   *  in `pendingDiscards`. */
  tabs: Accessor<readonly TabInfo[]>
  /** Every tab this shell opened, in order, including a chat whose discard
   *  waits on the runtime. Runner holds and composer claims follow it, so a
   *  chat the runtime keeps loses nothing. */
  openTabs: Accessor<readonly TabInfo[]>
  openSessionTab(sessionId: string): void
  closeSessionTab(sessionId: string): void
  openPendingTab(key: string): void
  removePendingTab(key: string): void
  hasPendingTab(key: string): boolean
  isTransientSessionTab(sessionId: string): boolean
  reorderTab(tabId: string, beforeTabId: string | null): void
}

type LiveState = Pick<TabPresentation, "isBusy" | "mark">

function deriveLiveState(deps: TabsDeps, id: string): LiveState {
  return { isBusy: isWorkingStatus(deps.signals.statusView(id)), mark: deps.signals.chatMark(id) }
}

/** Tabs are the sessions this shell instance explicitly opened. The catalog still
 *  supplies titles and live lifecycle metadata, but global runtime
 *  `active` state is not tab membership. Busy state is a status read, and
 *  the mark is a read of the project's waiting and unread sets. */
function createTabs(deps: TabsDeps): Accessor<readonly TabInfo[]> {
  const summariesById = createMemo(() => new Map(deps.sessions().map((session) => [session.id, session])))

  const tabIds = createMemo<readonly string[]>(() => {
    const fgId = deps.signals.foregroundId()
    const summaries = summariesById()
    const ids = deps.openSessionIds().filter((id) => summaries.has(id))
    if (!fgId || ids.includes(fgId)) return ids
    return [...ids, fgId]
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
        return { kind: "session", id, title: liveShortTitle || UNTITLED_SESSION_TITLE, isForeground: true, ...liveState() }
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
  const [openTargets, setOpenTargets] = createSignal<readonly ForegroundTarget[]>([])
  const openSessionIds = createMemo(() => openTargets().flatMap((target) => target.kind === "session" ? [target.sessionId] : []))
  const sessionTabs = createTabs({ sessions: deps.sessions, openSessionIds, signals: deps.signals })
  const openTabs = createMemo<readonly TabInfo[]>(() => {
    const durable = new Map(sessionTabs().map((tab) => [tab.id, tab]))
    const foreground = deps.signals.foregroundTarget()
    const rows: TabInfo[] = []
    for (const target of openTargets()) {
      if (target.kind === "pending") {
        rows.push({ kind: "pending", id: target.key, title: "Opening", isForeground: foreground?.kind === "pending" && foreground.key === target.key, isBusy: false })
      } else {
        const row = durable.get(target.sessionId)
        if (row) rows.push(row)
        durable.delete(target.sessionId)
      }
    }
    return [...rows, ...durable.values()]
  })
  const tabs = createMemo<readonly TabInfo[]>(() => {
    const discarding = deps.signals.pendingDiscards()
    const open = openTabs()
    return discarding.size === 0 ? open : open.filter((tab) => !discarding.has(tab.id))
  })

  function openSessionTab(sessionId: string): void {
    setOpenTargets((targets) => targets.some((target) => target.kind === "session" && target.sessionId === sessionId) ? targets : [...targets, { kind: "session", sessionId }])
  }

  function closeSessionTab(sessionId: string): void {
    setOpenTargets((targets) => targets.filter((target) => target.kind !== "session" || target.sessionId !== sessionId))
  }

  function openPendingTab(key: string): void {
    setOpenTargets((targets) => [...targets, { kind: "pending", key }])
  }
  function removePendingTab(key: string): void {
    setOpenTargets((targets) => targets.filter((target) => target.kind !== "pending" || target.key !== key))
  }
  function hasPendingTab(key: string): boolean {
    return openTargets().some((target) => target.kind === "pending" && target.key === key)
  }
  function isTransientSessionTab(sessionId: string): boolean {
    const row = deps.sessions().find((session) => session.id === sessionId)
    return isEmptyNewChat(row, deps.signals.outputView(sessionId))
  }

  function reorderTab(tabId: string, beforeTabId: string | null): void {
    setOpenTargets((targets) => {
      const id = (target: ForegroundTarget) => target.kind === "session" ? target.sessionId : target.key
      const moved = targets.find((target) => id(target) === tabId)
      if (!moved) return targets
      const without = targets.filter((target) => target !== moved)
      const targetIndex = beforeTabId === null ? without.length : without.findIndex((target) => id(target) === beforeTabId)
      if (targetIndex === -1) return targets
      const next = [...without.slice(0, targetIndex), moved, ...without.slice(targetIndex)]
      return next.every((target, index) => target === targets[index]) ? targets : next
    })
  }

  return { tabs, openTabs, openSessionTab, closeSessionTab, openPendingTab, removePendingTab, hasPendingTab, isTransientSessionTab, reorderTab }
}
