import type { ChatTurnTimes, StoppedChat } from "../../session/unread-protocol-types.js"
import type { AccountFeedChat } from "../../rpc/account-feed.js"
import { distinguishingPath } from "../format.js"
import type { FeedProjectChats } from "./account-feed-reader.js"
import { compareNeedingPlaces, needingPlace, type NeedingPlace } from "./needing-chats.js"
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

/** One project's group. `path` is the part of its path that tells it apart
 *  from another listed project of the same name. */
interface AccountProjectGroup {
  readonly project: FeedProjectChats
  readonly path: string | undefined
  readonly working: readonly AccountListedChat[]
  readonly recent: readonly AccountListedChat[]
}

/** The session list of every known project (ARCH-PROTOCOL-073,
 *  PI-INTERACTION-184): the chats that need the person over all projects,
 *  then one group for each project. */
export interface AccountSessionList {
  /** Questions newest first, then stopped unread chats newest first. */
  readonly needsYou: readonly AccountListedChat[]
  readonly projects: readonly AccountProjectGroup[]
}

/** Files the chats of every project of the account feed with the rules of
 *  `groupSessionList`, and orders the projects: `frontProjectId`, the project
 *  of the chat in front, comes first, then the others by the latest turn of
 *  their chats, then the projects with no chat by their last use
 *  (PI-INTERACTION-189). A terminal supplies its local pins. Within Recent it
 *  shows active chats, then pinned inactive chats, then the rest. */
export function groupAccountSessions(input: {
  readonly projects: readonly FeedProjectChats[]
  readonly frontProjectId?: string
  readonly pinned?: (projectId: string, sessionId: string) => boolean
}): AccountSessionList {
  const needing: { readonly place: NeedingPlace; readonly entry: AccountListedChat }[] = []
  const groups = input.projects.map((project) => {
    const needsYou = selectNeedsYou({
      listed: project.listed,
      waiting: { sessions: project.listed.flatMap(({ id, question }) => question === undefined ? [] : [{ sessionId: id, openedAt: question.openedAt }]) },
      unread: {
        stopped: project.listed.flatMap(({ id, stopped }) => stopped === undefined ? [] : [{ sessionId: id, ...stopped }]),
        unread: project.listed.flatMap(({ id, unread }) => unread ? [id] : []),
        turns: {},
      },
    })
    const chats = fileChats({ rows: project.listed, needsYou, working: (chat) => chat.working, activeAt: (chat) => chat.lastActiveAt })
      .map((chat): AccountListedChat => ({ ...chat, key: `${project.id}/${chat.row.id}`, project, ...(input.pinned?.(project.id, chat.row.id) ? { pinned: true } : {}) }))
    for (const entry of chats) {
      if (entry.group === "Needs you") needing.push({ place: needingPlace(project.id, entry.row), entry })
    }
    const recent = chats.filter((chat) => chat.group === "Recent")
    if (input.pinned) {
      const rank = ({ row, pinned }: AccountListedChat) => row.active ? 0 : pinned ? 1 : 2
      recent.sort((left, right) => rank(left) - rank(right))
    }
    return {
      project,
      path: distinguishingPath(project, input.projects),
      working: chats.filter((chat) => chat.group === "Working"),
      recent,
      latestTurnAt: project.listed.reduce((latest, chat) => Math.max(latest, chat.lastActiveAt), Number.NEGATIVE_INFINITY),
    }
  })
  const front = (id: string): number => id === input.frontProjectId ? 0 : 1
  return {
    needsYou: needing.toSorted((first, second) => compareNeedingPlaces(first.place, second.place)).map(({ entry }) => entry),
    projects: groups
      .toSorted((first, second) => front(first.project.id) - front(second.project.id)
        || newestFirst(first.latestTurnAt, second.latestTurnAt)
        || newestFirst(first.project.lastUsedAt, second.project.lastUsedAt)
        || first.project.id.localeCompare(second.project.id))
      .map(({ latestTurnAt: _ordered, ...group }) => group),
  }
}

function newestFirst(first: number, second: number): number {
  return first === second ? 0 : first > second ? -1 : 1
}
