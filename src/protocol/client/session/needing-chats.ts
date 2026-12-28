import type { AccountFeedChat } from "../../rpc/account-feed.js"

/** A chat as its question or its stop orders it and names it. */
export type NeedingChat = Pick<AccountFeedChat, "id" | "title" | "shortTitle" | "question" | "stopped">

/** The chats of one project that need the person. It offers no list of them,
 *  so no reader walks them for each change (ARCH-SUBSTRATE-017). */
export interface NeedingChats {
  /** One summary per alert kind, for hosts that accept only some kinds. */
  readonly groups: readonly { readonly count: number; readonly first: NeedingChat }[]
  readonly count: number
  /** The one that Needs you shows first. */
  readonly first: NeedingChat | undefined
  /** Whether a chat needs the person, by what the owner of this value holds now. */
  readonly has: (chatId: string) => boolean
  /** The chat with this id, while it needs the person. */
  readonly get: (chatId: string) => NeedingChat | undefined
  /** The first chat, in the order of Needs you, that `comes` accepts. It must
   *  accept every chat after one that it accepts, so that a search can halve. */
  readonly from: (comes: (chat: NeedingChat) => boolean) => NeedingChat | undefined
}

/** Where a chat stands in Needs you over every project. It outlives the chat's stay there. */
export interface NeedingPlace {
  readonly asks: boolean
  readonly since: number
  /** Tells apart chats of one moment. */
  readonly key: string
}

export function needingPlace(projectId: string, { id, question, stopped }: Pick<NeedingChat, "id" | "question" | "stopped">): NeedingPlace {
  return { asks: question !== undefined, since: question?.openedAt ?? stopped?.stoppedAt ?? 0, key: `${projectId}/${id}` }
}

/** The order of Needs you (PI-INTERACTION-184): questions newest first, then
 *  chats that stopped unread newest first. A chat with both is a question. */
export function compareNeedingPlaces(left: NeedingPlace, right: NeedingPlace): number {
  return Number(right.asks) - Number(left.asks) || right.since - left.since || left.key.localeCompare(right.key)
}

/** A chat that needs the person, with its project and its place. */
interface NeedingEntry<Project> {
  readonly project: Project
  readonly chat: NeedingChat
  readonly place: NeedingPlace
}

/** The chat that stands next after `place` in Needs you over `projects`, or the
 *  first one when none does. It reads no chat that needs nobody. */
export function nextNeedingChat<Project extends { readonly id: string; readonly needing: NeedingChats }>(projects: readonly Project[], place: NeedingPlace | undefined): NeedingEntry<Project> | undefined {
  function firstOf(comes: (candidate: NeedingPlace) => boolean): NeedingEntry<Project> | undefined {
    let first: NeedingEntry<Project> | undefined
    for (const project of projects) {
      const chat = project.needing.from((candidate) => comes(needingPlace(project.id, candidate)))
      const entry = chat && { project, chat, place: needingPlace(project.id, chat) }
      if (entry && (first === undefined || compareNeedingPlaces(entry.place, first.place) < 0)) first = entry
    }
    return first
  }
  return (place && firstOf((candidate) => compareNeedingPlaces(candidate, place) > 0)) ?? firstOf(() => true)
}

/** Whether a chat waits on a question or stopped unread. */
export function needsPerson(chat: Pick<AccountFeedChat, "question" | "stopped">): boolean {
  return chat.question !== undefined || chat.stopped !== undefined
}

/** The order of Needs you within one project. */
export function compareNeedingChats(left: NeedingChat, right: NeedingChat): number {
  return compareNeedingPlaces(needingPlace("", left), needingPlace("", right))
}

/** Alerts that can be reported together. A question takes precedence over a stop. */
export function needKind(chat: NeedingChat) {
  return chat.question ? "question" : chat.stopped?.ending.kind === "completed" ? "completed" : "error"
}

/** Summarize ordered alert groups without walking the chats in each group. */
export function needGroups(groups: readonly (readonly NeedingChat[])[]): NeedingChats["groups"] {
  return groups.flatMap((group) => group[0] ? [{ first: group[0], count: group.length }] : [])
}

/** Moves one changed chat in `ordered`, which `compareNeedingChats` orders,
 *  and answers whether anything there changed. `before` is the chat as it was
 *  placed there, and `after` as it is now, or nothing for one that left. */
export function replaceNeedingChat(ordered: NeedingChat[], before: AccountFeedChat | undefined, after: AccountFeedChat | undefined): boolean {
  const leaves = before !== undefined && needsPerson(before)
  const enters = after !== undefined && needsPerson(after)
  if (leaves) ordered.splice(positionOf(ordered, before), 1)
  if (enters) ordered.splice(positionOf(ordered, after), 0, after)
  return leaves || enters
}

/** The first position whose chat does not come before `chat`. */
const positionOf = (ordered: readonly NeedingChat[], chat: NeedingChat): number => firstPosition(ordered, (candidate) => compareNeedingChats(candidate, chat) >= 0)

/** The first position that `comes` accepts, or the length. It halves, so `comes` accepts every later position too. */
export function firstPosition(ordered: readonly NeedingChat[], comes: (chat: NeedingChat) => boolean): number {
  let low = 0
  let high = ordered.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const candidate = ordered[middle]
    if (candidate === undefined || comes(candidate)) high = middle
    else low = middle + 1
  }
  return low
}
