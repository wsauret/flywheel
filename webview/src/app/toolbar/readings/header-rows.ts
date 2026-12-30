import { createComputed, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor, type Signal } from "solid-js"

import { changeHeaderChoice, type HeaderChange } from "../../../../../src/protocol/client/session/header/header-choice.js"
import { currentOf } from "../../../../../src/protocol/runtime/reading.js"
import { composeHeader } from "../../../../../src/protocol/client/session/header/header-composition.js"
import { headerStatistics } from "../../../../../src/protocol/client/session/header/session-readings.js"
import { sessionActiveMs, sessionHeaderTime } from "../../../../../src/protocol/client/work/session-time.js"
import type { HeaderStatistics } from "../../../../../src/protocol/protocol-module.js"
import { pageDomainReader } from "../../../client/domains/module-domain-views.js"
import type { ClientActions } from "../../../client/actions.js"
import { sessionLocationOf, summaryOf, type ClientViewState, type SessionSummary } from "../../../client/session/view-state.js"
import type { SheetBackdrop } from "../../sheets/sheet.js"

const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id, index) => id === right[index])

export interface HeaderRows {
  /** The chat in front, as the session lists hold it. */
  readonly chat: Accessor<SessionSummary | undefined>
  /** The chosen readings in order, then the others, with what each says now. */
  readonly rows: Accessor<ReturnType<typeof composeHeader>>
  readonly statistics: Accessor<HeaderStatistics | undefined>
  /** Whether the shown chat's settings are not there: they are read, their read
   *  failed, or another chat's stand in. No setting is written then. */
  readonly waiting: Accessor<boolean>
  /** Moves a chosen reading in front of `before`, or to the end for null. The
   *  new order shows at once and gives way to the saved one, which is the old
   *  order again when the write fails. Does nothing while `waiting`. */
  readonly move: (id: string, before: string | null) => void
  /** The ids of the chosen readings that the header has no room for. The header
   *  writes them as it measures, and the editor names them. */
  readonly hidden: Signal<readonly string[]>
  /** True while the header editor is open: then a chosen reading with nothing
   *  to say shows its placeholder (PI-INTERACTION-232). */
  readonly setEditing: (editing: boolean) => void
  /** The readings as the header editor's scrim reaches them. The header writes
   *  it while it is mounted. */
  readonly backdrop: Signal<SheetBackdrop | undefined>
}

/** The header readings of the chat in front. A client creates them once, so
 *  the header and its editor show one order, also while a move saves. They
 *  select from the frame that the client already holds, so a new frame or a
 *  tick of the clock starts no request (ARCH-STRUCTURE-047). */
export function createHeaderRows({ state, actions }: { readonly state: Accessor<ClientViewState>; readonly actions: Pick<ClientActions, "applySetting"> }): HeaderRows {
  const [now, setNow] = createSignal(Date.now())
  const working = createMemo(() => state().activeTime?.streamingStartedAt != null)
  createEffect(on(working, (ticks) => {
    if (!ticks) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  }))

  const saved = createMemo<readonly string[]>(() => state().settings?.header ?? [], [], { equals: sameIds })
  const [moved, setMoved] = createSignal<readonly string[]>()
  const choice = () => moved() ?? saved()
  let writes = 0
  /** The orders that the running moves pass through, from the saved one on. */
  let passed: (readonly string[])[] = []
  const passing = (ids: readonly string[]) => passed.some((order) => sameIds(order, ids))
  createComputed(on(saved, (ids) => { if (writes === 0 || sameIds(ids, untrack(moved) ?? ids)) setMoved(undefined) }, { defer: true }))
  const waiting = createMemo(() => currentOf(state().panelSettings) === undefined)
  const move = (id: string, before: string | null) => {
    if (waiting()) return
    const change: HeaderChange = { kind: "move", id, before }
    const next = changeHeaderChoice(choice(), change)
    if (next === choice()) return
    if (writes === 0) passed = [saved()]
    passed.push(next)
    setMoved(next)
    writes += 1
    void actions.applySetting({ kind: "change-header", change }).then((outcome) => {
      writes -= 1
      // When the read after a write fails, the frame still shows an order that
      // the moves passed through until the read's retry answers.
      const failed = outcome.kind === "notice" && outcome.severity === "warning"
      if (failed || (writes === 0 && !passing(saved()))) setMoved(undefined)
    })
  }

  // A list keeps its identity while its rows do, so a frame or a tick that
  // changes neither list searches nothing (ARCH-SUBSTRATE-017).
  const lists = createMemo(() => { const { sessionId, sessions, children } = state(); return { sessionId, sessions, children } }, undefined, {
    equals: (left, right) => left?.sessionId === right.sessionId && left.sessions === right.sessions && left.children === right.children,
  })
  const chat = createMemo(() => summaryOf(lists(), lists().sessionId))
  const statistics = createMemo(() => {
    const { activeTime, blocks, budget, sessionId } = state()
    if (sessionId === undefined || budget === undefined) return undefined
    // A new chat has nothing to read until its first message.
    if (!budget.totalsLoading && budget.totalTokens === 0 && budget.cost === 0 && blocks.length === 0) return undefined
    return headerStatistics({
      budget,
      ...sessionHeaderTime(chat(), sessionActiveMs(activeTime, now())),
      compactionThreshold: budget.compactionThreshold,
    })
  })
  const read = pageDomainReader(state)
  const [editing, setEditing] = createSignal(false)
  const rows = createMemo(() => {
    const { project, directory, branch } = sessionLocationOf(state())
    return composeHeader({
      choice: choice(),
      editing: editing(),
      enabled: state().settings?.moduleIds,
      views: { surface: "webview", statistics: statistics(), project, directory, branch, read },
    })
  })
  return { chat, rows, statistics, waiting, move, hidden: createSignal<readonly string[]>([]), setEditing, backdrop: createSignal<SheetBackdrop>() }
}
