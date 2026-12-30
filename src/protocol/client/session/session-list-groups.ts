import type { ChatTurnTimes, StoppedChat } from "../../session/unread-protocol-types.js"
import type { AccountFeedChat } from "../../rpc/account-feed.js"
import { distinguishingPath } from "../format.js"
import type { FeedProjectChats } from "./account-feed-reader.js"
import { compareNeedingPlaces, needingPlace } from "./needing-chats.js"
import { selectNeedsYou, type NeedsYou } from "./needs-you.js"

/** The groups of every session list, in the order a list shows them
 *  (PI-INTERACTION-184). */
export type SessionListGroup = "Needs you" | "Working" | "Recent"

/** The latest turn times that a client holds, or undefined before its first
 *  read answers, when that read failed, or when the runtime does not serve it. */
export type ListedTurns = ChatTurnTimes | undefined

/** What the selector reads of one listed chat: the times that stand in for
 *  a latest turn that the runtime does not know, as ISO timestamps. */
interface ListedChat {
  readonly id: string
  readonly createdAt?: string
  readonly lastUpdated: string
}

/** One listed chat in its place. `lastActiveAt`, in epoch milliseconds, is
 *  what the row's time column shows: the stop of a chat that stopped unread,
 *  else its latest turn. `stopped` is the stop of a chat filed under Needs
 *  you because it stopped unread. */
export interface GroupedChat<Row> {
  readonly row: Row
  readonly group: SessionListGroup
  readonly lastActiveAt: number
  readonly stopped: StoppedChat | undefined
}

/** Files every listed chat under Needs you, Working, or Recent, and orders
 *  each group (ARCH-PROTOCOL-073). Needs you keeps the order of `needsYou`.
 *  Working holds the other chats whose agent works by `working`, the rule
 *  the row's spinner uses, and Recent the rest; both list chats by their
 *  latest turn, newest first (PI-INTERACTION-189). A chat with no time in
 *  `turns` takes the time it was created, else the time of its last change.
 *  Opening, closing, or reading a chat changes none of these inputs except
 *  `lastUpdated`, which orders only a chat that has neither of the others.
 *  Before the times arrive the rows take their own times, and they re-sort
 *  once when the times arrive. */
export function groupSessionList<Row extends ListedChat>(input: {
  readonly rows: readonly Row[]
  readonly needsYou: NeedsYou
  readonly working: (row: Row) => boolean
  readonly turns: ListedTurns
}): GroupedChat<Row>[] {
  return fileChats({ ...input, activeAt: (row) => latestTurnAt(row, input.turns) })
}

/** The time that orders a chat: its latest turn, else its creation, else its last change. */
export function latestTurnAt(row: ListedChat, turns: ListedTurns): number {
  return turns?.[row.id] ?? Date.parse(row.createdAt ?? row.lastUpdated)
}

/** The groups and the order of one project's chats, whatever states their times. */
function fileChats<Row extends { readonly id: string }>(input: {
  readonly rows: readonly Row[]
  readonly needsYou: NeedsYou
  readonly working: (row: Row) => boolean
  readonly activeAt: (row: Row) => number
}): GroupedChat<Row>[] {
  const { activeAt } = input
  const byId = new Map(input.rows.map((row) => [row.id, row]))
  const needing = input.needsYou.rows.flatMap((need): GroupedChat<Row>[] => {
    const row = byId.get(need.sessionId)
    if (row === undefined) return []
    const stopped = need.kind === "stopped" ? need.stopped : undefined
    return [{ row, group: "Needs you", lastActiveAt: stopped?.stoppedAt ?? activeAt(row), stopped }]
  })
  const filed = new Set(needing.map((entry) => entry.row.id))
  const rest = input.rows
    .filter((row) => !filed.has(row.id))
    .map((row): GroupedChat<Row> => ({ row, group: input.working(row) ? "Working" : "Recent", lastActiveAt: activeAt(row), stopped: undefined }))
    .toSorted((left, right) => right.lastActiveAt - left.lastActiveAt || left.row.id.localeCompare(right.row.id))
  return [...needing, ...rest.filter((entry) => entry.group === "Working"), ...rest.filter((entry) => entry.group === "Recent")]
}

/** One chat of a list of several projects. Two projects can hold a chat of
 *  one id, as a copied project folder does, so `key` names both. */
export interface AccountListedChat extends GroupedChat<AccountFeedChat> {
  readonly key: string
  readonly pinned?: boolean
  readonly project: FeedProjectChats
}

/** Keep the session list's order, project labels and chat identity, including
 *  closed sessions and chats of the same id in different projects. */
export function inboxRows(needsYou: readonly AccountListedChat[]) {
  return needsYou.map(({ project, row: chat }) => ({ project, chat, place: needingPlace(project.id, chat) }))
}

/** One project's group. `path` is the part of its path that tells it apart
 *  from another listed project of the same name. */
interface AccountProjectGroup {
  readonly project: FeedProjectChats
  readonly path: string | undefined
  readonly working: readonly AccountListedChat[]
  readonly recent: readonly AccountListedChat[]
}

/** The same rows in mixed lists and per-project groups (ARCH-PROTOCOL-073). */
export interface AccountSessionList {
  /** Questions newest first, then stopped unread chats newest first. */
  readonly needsYou: readonly AccountListedChat[]
  readonly working: readonly AccountListedChat[]
  readonly recent: readonly AccountListedChat[]
  readonly projects: readonly AccountProjectGroup[]
}

type Pinned = (projectId: string, sessionId: string) => boolean

/** Files one project view. A browser can retain this result until that
 *  project or its local pins change. */
export function groupAccountProject(project: FeedProjectChats, pinned?: Pinned) {
  const { listed } = project
  const needsYou = selectNeedsYou({
    listed,
    waiting: { sessions: listed.flatMap(({ id, question }) => question === undefined ? [] : [{ sessionId: id, openedAt: question.openedAt }]) },
    unread: {
      stopped: listed.flatMap(({ id, stopped }) => stopped === undefined ? [] : [{ sessionId: id, ...stopped }]),
      unread: listed.flatMap(({ id, unread }) => unread ? [id] : []),
      turns: {},
    },
  })
  const chats = fileChats({ rows: listed, needsYou, working: (chat) => chat.working, activeAt: (chat) => chat.lastActiveAt })
    .map((chat): AccountListedChat => ({ ...chat, key: `${project.id}/${chat.row.id}`, project, ...(pinned?.(project.id, chat.row.id) ? { pinned: true } : {}) }))
  const recent = chats.filter((chat) => chat.group === "Recent")
  if (pinned) recent.sort(byPin)
  return {
    project,
    needing: chats.filter(chat => chat.group === "Needs you").map(entry => ({ place: needingPlace(project.id, entry.row), entry })),
    working: chats.filter((chat) => chat.group === "Working"),
    recent,
    // A session that asks a question can still work, though it is under Needs you.
    works: listed.some((chat) => chat.working),
    latestTurnAt: listed.reduce((latest, chat) => Math.max(latest, chat.lastActiveAt), Number.NEGATIVE_INFINITY),
  }
}

function byPin(left: AccountListedChat, right: AccountListedChat): number {
  const rank = ({ row, pinned }: AccountListedChat) => pinned ? 0 : row.active ? 1 : 2
  return rank(left) - rank(right)
}

/** Mixes filed projects with the same pin policy as their Recent groups. */
export function combineAccountSessions(groups: readonly ReturnType<typeof groupAccountProject>[], withPins: boolean): AccountSessionList {
  const projects = groups.map(group => group.project)
  const byTurn = (left: AccountListedChat, right: AccountListedChat) => right.lastActiveAt - left.lastActiveAt || left.key.localeCompare(right.key)
  // Mixed on the first read: the terminal's list of one project reads neither,
  // and only a mixed search reads all of Recent.
  let working: AccountListedChat[] | undefined
  let recent: AccountListedChat[] | undefined
  return {
    needsYou: groups.flatMap(group => group.needing).sort((first, second) => compareNeedingPlaces(first.place, second.place)).map(({ entry }) => entry),
    get working() {
      working ??= groups.flatMap(group => group.working).sort(byTurn)
      return working
    },
    get recent() {
      recent ??= groups.flatMap(group => group.recent).sort((left, right) => (withPins && byPin(left, right)) || byTurn(left, right))
      return recent
    },
    projects: groups
      .toSorted((first, second) => Number(second.works) - Number(first.works)
        || newestFirst(first.latestTurnAt, second.latestTurnAt)
        || newestFirst(first.project.lastUsedAt, second.project.lastUsedAt)
        || first.project.id.localeCompare(second.project.id))
      .map(group => ({ project: group.project, path: distinguishingPath(group.project, projects), working: group.working, recent: group.recent })),
  }
}

/** Files the chats of every project of the account feed with the rules of
 *  `groupSessionList`, and orders the projects: those with a working chat
 *  come first, then the others, each part by the latest turn of its chats,
 *  then the projects with no chat by their last use (PI-INTERACTION-189).
 *  With local pins, Recent shows pinned chats, then active chats, then the
 *  rest. */
export function groupAccountSessions(input: {
  readonly projects: readonly FeedProjectChats[]
  readonly pinned?: Pinned
}): AccountSessionList {
  return combineAccountSessions(input.projects.map(project => groupAccountProject(project, input.pinned)), !!input.pinned)
}

function newestFirst(first: number, second: number): number {
  return first === second ? 0 : first > second ? -1 : 1
}
