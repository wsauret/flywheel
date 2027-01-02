import { isInterruptible, offeredSessionControls, sessionControls, withDetailEvidence } from "../../../../protocol/client/work/session-controls.js"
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
  /** No client holds the chat's detail any more, so no later read corrects
   *  what it admits. The Resume of an interrupted turn stands until the turn
   *  runs again: the steps of agents that still work publish the row often,
   *  and the listing cannot tell the Resume. */
  detailReleased(sessionId: string): void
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
  // What the feed reads of each held session's status: no later read of the
  // executor answers it for the feed.
  const held = new Map<string, LiveWork>()
  let heardDuringRead: Set<string> | undefined
  const followers = new Set<ListedChats>()

  const touch = (sessionId: string): void => { for (const follower of followers) follower.touch(sessionId) }
  const live = (sessionId: string): LiveWork => held.get(sessionId) ?? AT_REST
  const working = (sessionId: string): boolean => live(sessionId).works
  // A running turn publishes many statuses, and only one that starts or ends
  // the work or the turn changes the feed row.
  function changeLive(sessionId: string, next: LiveWork | undefined): void {
    const before = live(sessionId)
    const { works, interruptible } = next ?? AT_REST
    if (next === undefined) held.delete(sessionId)
    else held.set(sessionId, next)
    // A turn that runs again makes the evidence of its last end stale.
    if (interruptible && !before.interruptible) admissions.delete(sessionId)
    if (works !== before.works || interruptible !== before.interruptible) touch(sessionId)
  }
  function set(row: SessionCatalogRow): SessionCatalogRow {
    const admitted = withDetailEvidence(row, admissions.get(row.id))
    const before = rows.get(row.id)
    rows.set(row.id, admitted)
    // Each model call of a chat, and of every agent under it, moves its usage.
    // The end of the work touches the row, so the feed takes the usage then.
    if (!working(row.id) || JSON.stringify(titleOf(before, live(row.id))) !== JSON.stringify(titleOf(admitted, live(row.id)))) touch(row.id)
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
    detailReleased(sessionId) {
      if (live(sessionId).interruptible || !sessionControls(admissions.get(sessionId)).resume) admissions.delete(sessionId)
    },
    executorHolds: (sessionId) => held.has(sessionId),
    executorHeld: () => [...held.keys()],
    statusChanged(sessionId, status) {
      heardDuringRead?.add(sessionId)
      changeLive(sessionId, status === null ? undefined : liveWork(status))
    },
    runnerAttached(sessionId) { if (!held.has(sessionId)) changeLive(sessionId, AT_REST) },
    startStatusRead() {
      const heard = new Set<string>()
      heardDuringRead = heard
      return (views) => {
        heardDuringRead = undefined
        const read = new Map(views.flatMap(({ sessionId, view }) => view === null || heard.has(sessionId) ? [] : [[sessionId, liveWork(view)] as const]))
        for (const sessionId of held.keys()) if (!read.has(sessionId) && !heard.has(sessionId)) changeLive(sessionId, undefined)
        for (const [sessionId, work] of read) changeLive(sessionId, work)
      }
    },
    executionReset() {
      for (const sessionId of held.keys()) changeLive(sessionId, undefined)
      for (const [sessionId, row] of rows) if (row.step !== undefined) rows.set(sessionId, withoutStep(row))
    },
    follow(options) {
      const followed = createListedChats({
        titles: { load: inputs.load, ids: () => rows.keys(), of: (sessionId) => withUsage(titleOf(rows.get(sessionId), live(sessionId)), rows.get(sessionId), working(sessionId)) },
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

/** Whether a held session's status is a working one, and whether it has a turn that an Interrupt cuts. */
interface LiveWork {
  readonly works: boolean
  readonly interruptible: boolean
}

const AT_REST: LiveWork = { works: false, interruptible: false }

const liveWork = (status: StatusView): LiveWork => ({ works: isWorkingStatus(status), interruptible: isInterruptible(status) })

/** What a session list takes from a chat's catalog row and its live work, without its usage. */
function titleOf(row: SessionCatalogRow | undefined, { interruptible }: LiveWork): ChatTitleRow | undefined {
  if (row === undefined) return undefined
  const control = offeredSessionControls(row, interruptible).primary
  return {
    title: row.title,
    ...(row.shortTitle === undefined ? {} : { shortTitle: row.shortTitle }),
    active: row.lifecycleState === "active",
    ...(control === null ? {} : { control }),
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
