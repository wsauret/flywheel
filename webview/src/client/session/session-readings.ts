import type { SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { BudgetSummary } from "../../../../src/protocol/client/host/host-contract.js"
import { budgetCursor, isBudgetPayload, type BudgetView } from "../../../../src/protocol/session/budget-protocol-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { mergeBudgetView } from "../../../../src/protocol/client/session/known-totals.js"
import { createSessionReadingFamily, type SessionReadingFamily, type SessionViewStore } from "../../../../src/protocol/client/session/session-reading-family.js"
import { isStatusPayload, isWorkingStatus, statusCursor, type StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { isQuestionPayload, questionCursor, type PendingQuestionView } from "../../../../src/protocol/session/question-protocol-types.js"

/** Status and budget readings follow every live catalog row, every held
 *  child, every session that a view shows, which no list may name yet, and
 *  every child whose card watches its status. They reach every client whichever session it
 *  shows, so a return to a session shows its known budget in the tap and
 *  reads nothing for it. The shared reading family decides every read: it
 *  reads each followed session once on each lane, reads what it follows in
 *  one batch per domain, orders each read against its live patches, and
 *  keeps the visible readings across a reconnect without depending on
 *  catalog changes.
 *
 *  The question reading follows the sessions whose dock the page shows or
 *  keeps for a return: the sessions that `shows` and the resident ones that `keeps`
 *  names, a bounded few. A listed row reads no question: its waiting mark reads the
 *  project's waiting set (ARCH-PROTOCOL-068). The question reading is the
 *  durable question projection, which every settlement path advances, so the
 *  dock never waits on a transcript patch that may never come. */
export function createSessionReadings(options: {
  readonly connection: RuntimeConnection
  /** Hears each session whose readings changed, or no id when a change also
   *  reaches the lists: a session started or stopped working. */
  readonly changed: (sessionId?: string) => void
  /** Whether a view shows the session. */
  readonly shows: (sessionId: string) => boolean
  /** Whether the page keeps a session it does not show for a return, so its
   *  dock shows the question at once. */
  readonly keeps?: (sessionId: string) => boolean
}) {
  const { connection, shows } = options
  let statuses: ReadonlyMap<string, StatusView> = new Map()
  let budgets: ReadonlyMap<string, BudgetView> = new Map()
  let pendingQuestions: ReadonlyMap<string, PendingQuestionView> = new Map()
  /** The sessions the last reconcile admitted: listed rows and held children. */
  let admitted: ReadonlySet<string> = new Set()
  /** The status listeners of the cards on screen, by the child each watches. */
  const watchers = new Map<string, Set<(view: StatusView | undefined) => void>>()
  let disposed = false
  /** A session whose readings this page follows: an admitted one, the
   *  shown one, which no list may name yet, such as a chat just created,
   *  or a child whose card watches it. The bus broadcasts the readings of
   *  every running session, unopened children among them; any other session
   *  costs nothing here. */
  const follows = (sessionId: string): boolean => admitted.has(sessionId) || shows(sessionId) || watchers.has(sessionId)

  /** What changed since the last publication, which one read can change for many sessions. */
  let touched = new Set<string>()
  let listsTouched = false
  /** Whether a retire is deleting views. Its caller already knows, and no
   *  publication follows it, so a record would wait for the next one and
   *  report the wrong sessions. */
  let retiring = false
  function changed(): void {
    const [sessions, lists] = [touched, listsTouched]
    touched = new Set()
    listsTouched = false
    if (lists) options.changed()
    else for (const sessionId of sessions) options.changed(sessionId)
  }

  function put<View>(views: ReadonlyMap<string, View>, sessionId: string, value: View | undefined): ReadonlyMap<string, View> {
    if (!retiring) touched.add(sessionId)
    const next = new Map(views)
    if (value === undefined) next.delete(sessionId); else next.set(sessionId, value)
    return next
  }
  function putStatus(sessionId: string, value: StatusView | undefined): void {
    if (!retiring && isWorkingStatus(statuses.get(sessionId)) !== isWorkingStatus(value)) listsTouched = true
    statuses = put(statuses, sessionId, value)
    for (const listener of watchers.get(sessionId) ?? []) listener(value)
  }
  const statusViews: SessionViewStore<StatusView> = {
    get: (sessionId) => statuses.get(sessionId),
    set: putStatus,
    delete: (sessionId) => { putStatus(sessionId, undefined) },
    keys: () => statuses.keys(),
  }
  const budgetViews: SessionViewStore<BudgetView> = {
    get: (sessionId) => budgets.get(sessionId),
    set: (sessionId, view) => { budgets = put(budgets, sessionId, view) },
    delete: (sessionId) => { budgets = put(budgets, sessionId, undefined) },
    keys: () => budgets.keys(),
  }
  const questionViews: SessionViewStore<PendingQuestionView> = {
    get: (sessionId) => pendingQuestions.get(sessionId),
    set: (sessionId, view) => { pendingQuestions = put(pendingQuestions, sessionId, view) },
    delete: (sessionId) => { pendingQuestions = put(pendingQuestions, sessionId, undefined) },
    keys: () => pendingQuestions.keys(),
  }

  const status = createSessionReadingFamily({
    domain: "status",
    cursor: statusCursor,
    client: connection,
    query: (sessionIds) => disposed || !sessionIds.some(follows) ? Promise.resolve({ snapshotPosition: 0, views: [] }) : connection.query({ type: "statusSnapshot", sessionIds: sessionIds.filter(follows) }),
    isPayload: isStatusPayload,
    payloadView: (payload) => (payload.kind === "status.updated" ? payload.status : null),
    admits: follows,
    views: statusViews,
    changed,
  })
  const budget = createSessionReadingFamily({
    domain: "budget",
    cursor: budgetCursor,
    client: connection,
    query: (sessionIds) => disposed || !sessionIds.some(follows) ? Promise.resolve({ snapshotPosition: 0, views: [] }) : connection.query({ type: "budgetSnapshot", sessionIds: sessionIds.filter(follows) }),
    isPayload: isBudgetPayload,
    payloadView: (payload) => (payload.kind === "budget.updated" ? payload.budget : null),
    settle: mergeBudgetView,
    admits: follows,
    views: budgetViews,
    changed,
  })
  const docked = (sessionId: string): boolean => !disposed && (shows(sessionId) || (options.keeps?.(sessionId) ?? false))
  const question = createSessionReadingFamily({
    domain: "question",
    cursor: questionCursor,
    client: connection,
    query: (sessionIds) => !sessionIds.some(docked) ? Promise.resolve({ snapshotPosition: 0, views: [] }) : connection.query({ type: "questionSnapshot", sessionIds: sessionIds.filter(docked) }),
    isPayload: isQuestionPayload,
    payloadView: (payload) => (payload.kind === "question.updated" ? payload.question : null),
    admits: docked,
    views: questionViews,
    changed,
  })
  const families = [status, budget]

  function follow(sessionIds: readonly string[]): void {
    for (const family of families) family.ensure(sessionIds)
  }

  function retire(sessionId: string, from: readonly SessionReadingFamily[] = families): void {
    retiring = true
    for (const family of from) family.retire(sessionId)
    retiring = false
  }

  return {
    get statuses() { return statuses },
    /** The known budget of every followed session, by id. */
    get budgets() { return budgets },
    /** The question that each docked session waits on, by its id. */
    get pendingQuestions() { return pendingQuestions },
    /** Admit live rows without re-reading unchanged rows; retire removed owners. */
    reconcile(rows: readonly SessionRow[]): void {
      if (disposed) return
      admitted = new Set(rows.map((row) => row.id))
      for (const id of new Set(families.flatMap((family) => family.sessionIds()))) if (!follows(id)) retire(id)
      follow(rows.flatMap((row) => row.lifecycleState === "active" ? [row.id] : []))
    },
    /** Follows the session that a view moved to, which no list may name yet.
     *  The readings of the session `left` stay while a list names it or
     *  another view shows it, so a return shows them. */
    moved(left: string | undefined, sessionId: string | undefined): void {
      if (disposed) return
      if (left !== undefined && !follows(left)) retire(left)
      for (const id of question.sessionIds()) if (!docked(id)) retire(id, [question])
      if (sessionId !== undefined) {
        follow([sessionId])
        question.ensure([sessionId])
      }
    },
    /** Follows the status of a session while a card shows it, and tells the
     *  listener each reading. The last release stops following it, unless a
     *  list, a hold, or a view still follows it. */
    subscribeStatus(sessionId: string, listener: (view: StatusView | undefined) => void): () => void {
      if (disposed) return () => {}
      const listeners = watchers.get(sessionId) ?? new Set()
      watchers.set(sessionId, listeners)
      listeners.add(listener)
      follow([sessionId])
      listener(statuses.get(sessionId))
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0 || watchers.get(sessionId) !== listeners) return
        watchers.delete(sessionId)
        if (!disposed && !follows(sessionId)) retire(sessionId)
      }
    },
    /** Reads the session's activity again after an explicit send, interrupt,
     *  or selection. */
    refreshStatus(sessionId: string | undefined): void {
      if (disposed || sessionId === undefined) return
      status.refresh([sessionId])
    },
    /** Returns the session's known totals with the workspace
     *  threshold. The recorded totals of its row stand in until the live ones
     *  land. `rowOf` can search the whole list, so it is called only while no
     *  live totals are held. */
    budgetSummary(sessionId: string, compactionThreshold: number | undefined, rowOf: (sessionId: string) => SessionRow | undefined): BudgetSummary | undefined {
      const known = budgets.get(sessionId)
      if (known?.totalsLoading === false) {
        const { tokens, ...summary } = known
        return { ...summary, totalTokens: tokens, compactionThreshold }
      }
      const row = rowOf(sessionId)
      if (row?.totalsLoading === false) return {
        totalsLoading: false,
        ...(row.totalsUpdating === undefined ? {} : { totalsUpdating: row.totalsUpdating }),
        totalTokens: row.totalTokens,
        cost: row.totalCost,
        billedCost: row.totalBilledCost,
        priceUnavailable: row.priceUnavailable,
        contextPercent: row.contextPercent,
        contextPromptTokens: row.contextPromptTokens,
        ...(row.compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens: row.compactionTriggerTokens }),
        compactionThreshold,
      }
      return known && { totalsLoading: true, compactionThreshold }
    },
    dispose(): void {
      disposed = true
      for (const family of families) family.dispose()
      question.dispose()
      watchers.clear()
    },
  }
}

export type SessionReadings = ReturnType<typeof createSessionReadings>
