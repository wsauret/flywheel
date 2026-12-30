import { sessionControls, withDetailEvidence } from "../../../../protocol/client/work/session-controls.js"
import type { SessionCatalogRow, SessionRow } from "../../../../protocol/runtime/app-service-types.js"
import { isWorkingStatus, type StatusView } from "../../../../protocol/session/status-protocol-types.js"
import { withoutStep } from "../../../session/control/session-catalog-row.js"
import { createListedChats, type ChatTitleRow, type ListedChats, type ListedChatsInputs, type ListedChatsOptions } from "./listed-chats.js"

/** The catalog rows of one open project, and the sessions whose live truth its
 *  executor holds. The account facade writes both here, so the account feed
 *  follows them with no read of its own (ARCH-PROTOCOL-071). */
export interface ProjectChatRows {
  get(sessionId: string): SessionCatalogRow | undefined
  has(sessionId: string): boolean
  values(): SessionCatalogRow[]
  /** Lists the row with what its held chat admits, and answers that row. */
  set(row: SessionCatalogRow): SessionCatalogRow
  /** Answers whether the session was listed. */
  remove(sessionId: string): boolean
  /** Keeps what a held chat's detail read admits, and answers the row when
   *  that changed it. The listing cannot tell turn-end evidence, such as
   *  Resume after an interrupt, and every chat a client shows is held, so its
   *  row carries the admission its detail read found, and a root chat surface
   *  reads it from that row (C5). */
  admit(sessionId: string, detail: SessionRow | null): SessionCatalogRow | undefined
  forgetAdmission(sessionId: string): void
  /** Whether the executor holds the session's live truth: it publishes a
   *  status for each one, a held runner or a released session it still owes
   *  output such as a kept command (status-projection.ts), and removes it when
   *  it lets go. A session the catalog lists without a runner still reads from
   *  the executor while it is held, so routing never waits on a history read. */
  executorHolds(sessionId: string): boolean
  executorHeld(): string[]
  /** The executor published a status, or `null` when it let the session go. */
  statusChanged(sessionId: string, status: StatusView | null): void
  /** The executor attached the session's runner. Its status follows. */
  runnerAttached(sessionId: string): void
  /** Starts a read of every status and answers the function that applies it.
   *  The read can be older than a status that arrives meanwhile, so that one stands. */
  startStatusRead(): (views: readonly { readonly sessionId: string; readonly view: StatusView | null }[]) => void
  /** The executor is gone, and with it every live session and step. */
  executionReset(): void
  /** Follows the listed chats until the release. Each follower hears every
   *  change, whichever others follow. While nothing follows, no feed row is computed. */
  follow(options: ListedChatsOptions): ListedChats
}

export function createProjectChatRows<Connection>(inputs: Pick<ListedChatsInputs<Connection>, "waiting" | "unread"> & {
  /** Resolves once the rows cover the whole catalog. */
  readonly load: () => Promise<void>
}): ProjectChatRows {
  const rows = new Map<string, SessionCatalogRow>()
  const admissions = new Map<string, SessionRow>()
  // Each value says whether the held session's status is a working one: no
  // later read of the executor answers it for the feed.
  const held = new Map<string, boolean>()
  let heardDuringRead: Set<string> | undefined
  const followers = new Set<ListedChats>()

  const touch = (sessionId: string): void => { for (const follower of followers) follower.touch(sessionId) }
  const working = (sessionId: string): boolean => held.get(sessionId) === true
  // A running turn publishes many statuses, and only one that starts or ends
  // the work changes the feed row.
  function hold(sessionId: string, works: boolean): void {
    const changes = works !== working(sessionId)
    held.set(sessionId, works)
    if (changes) touch(sessionId)
  }
  function letGo(sessionId: string): void {
    const changes = working(sessionId)
    held.delete(sessionId)
    if (changes) touch(sessionId)
  }
  function set(row: SessionCatalogRow): SessionCatalogRow {
    const admitted = withDetailEvidence(row, admissions.get(row.id))
    const before = rows.get(row.id)
    rows.set(row.id, admitted)
    // Each model call of a chat, and of every agent under it, moves its usage.
    // The end of the work touches the row, so the feed takes the usage then.
    if (!working(row.id) || JSON.stringify(titleOf(before)) !== JSON.stringify(titleOf(admitted))) touch(row.id)
    return admitted
  }

  return {
    get: (sessionId) => rows.get(sessionId),
    has: (sessionId) => rows.has(sessionId),
    values: () => [...rows.values()],
    set,
    remove(sessionId) {
      const removed = rows.delete(sessionId)
      if (removed) touch(sessionId)
      return removed
    },
    admit(sessionId, detail) {
      if (detail?.kind !== "chat") {
        admissions.delete(sessionId)
        return undefined
      }
      admissions.set(sessionId, detail)
      const prior = rows.get(sessionId)
      if (!prior) return undefined
      const row = withDetailEvidence(prior, detail)
      return JSON.stringify([row.admittedActions, row.stoppedBy]) === JSON.stringify([prior.admittedActions, prior.stoppedBy]) ? undefined : set(prior)
    },
    forgetAdmission(sessionId) { admissions.delete(sessionId) },
    executorHolds: (sessionId) => held.has(sessionId),
    executorHeld: () => [...held.keys()],
    statusChanged(sessionId, status) {
      heardDuringRead?.add(sessionId)
      if (status === null) letGo(sessionId)
      else hold(sessionId, isWorkingStatus(status))
    },
    runnerAttached(sessionId) { if (!held.has(sessionId)) hold(sessionId, false) },
    startStatusRead() {
      const heard = new Set<string>()
      heardDuringRead = heard
      return (views) => {
        heardDuringRead = undefined
        const live = new Map(views.flatMap(({ sessionId, view }) => view === null || heard.has(sessionId) ? [] : [[sessionId, isWorkingStatus(view)] as const]))
        for (const sessionId of held.keys()) if (!live.has(sessionId) && !heard.has(sessionId)) letGo(sessionId)
        for (const [sessionId, works] of live) hold(sessionId, works)
      }
    },
    executionReset() {
      for (const sessionId of held.keys()) letGo(sessionId)
      for (const [sessionId, row] of rows) if (row.step !== undefined) rows.set(sessionId, withoutStep(row))
    },
    follow(options) {
      const followed = createListedChats({
        titles: { load: inputs.load, ids: () => rows.keys(), of: (sessionId) => withUsage(titleOf(rows.get(sessionId)), rows.get(sessionId), working(sessionId)) },
        waiting: inputs.waiting,
        unread: inputs.unread,
        working,
      }, options)
      followers.add(followed)
      return {
        ...followed,
        release() {
          followed.release()
          followers.delete(followed)
        },
      }
    },
  }
}

/** What a session list takes from a chat's catalog row, without its usage. */
function titleOf(row: SessionCatalogRow | undefined): ChatTitleRow | undefined {
  if (row === undefined) return undefined
  return {
    title: row.title,
    ...(row.shortTitle === undefined ? {} : { shortTitle: row.shortTitle }),
    active: row.lifecycleState === "active",
    ...(sessionControls(row).resume ? { resumable: true } : {}),
    ...(row.step === undefined ? {} : { step: row.step }),
    ...(row.notices.some((notice) => notice.severity === "error") ? { error: true } : {}),
    createdAt: Date.parse(row.createdAt ?? row.lastUpdated),
    ...(row.totalsLoading || row.diffStats === undefined ? {} : { diffStats: row.diffStats }),
  }
}

/** Adds the usage, which `works` marks as passed by newer work. */
function withUsage(title: ChatTitleRow | undefined, row: SessionCatalogRow | undefined, works: boolean): ChatTitleRow | undefined {
  if (title === undefined || row === undefined || row.totalsLoading) return title
  const { totalCost, totalBilledCost, priceUnavailable, totalTokens, contextPercent, durationMs } = row
  return { ...title, usage: { ...(works || row.totalsUpdating ? { totalsUpdating: true } : {}), totalCost, totalBilledCost, priceUnavailable, totalTokens, contextPercent, durationMs } }
}
