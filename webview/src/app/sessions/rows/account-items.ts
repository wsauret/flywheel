import { createMemo, mapArray } from "solid-js"
import { sessionTitleMatcher } from "../../../../../src/protocol/client/session/session-search.js"
import type { AccountFeedChat } from "../../../../../src/protocol/rpc/account-feed.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { combineAccountSessions, groupAccountProject, type AccountListedChat } from "../../../../../src/protocol/client/session/session-list-groups.js"
import { SESSION_LIST_PREVIEWS } from "../../../../../src/protocol/settings/setting-catalog.js"
import { QUESTION_WITHOUT_TEXT, type ClientViewState, type SessionSummary } from "../../../client/session/view-state.js"
import type { AccountSessions } from "../../../client/session/account/account-sessions.js"
import { layoutSessionRows, type SessionRow } from "./session-rows.js"

export type ListItem = { /** What the item showed left the list, and its empty place stays until the list files its rows again. */ gone?: true } & (
  /** `more` says that the project holds sessions that its preview leaves out. */
  | { key: string; kind: "project"; project: FeedProjectChats; more: boolean; row?: never; named?: never; resumable?: never }
  /** Only a row that the account feed named has a project. */
  | { key: string; kind: "chat"; project: FeedProjectChats | undefined; row: SessionRow; named: boolean; resumable: boolean; more?: never })

const chatKey = (listed: string) => `chat:${listed}`

/** A row of the attached project's own catalog while the feed does not name the
 *  project. It has the key of the feed's row for the same chat, so the feed
 *  patches the row in place when it arrives. */
export function attachedItem(row: SessionRow, projectId: string | undefined): ListItem {
  const { id } = row.session
  return { key: projectId === undefined ? id : chatKey(`${projectId}/${id}`), kind: "chat", project: undefined, row, named: false, resumable: false }
}

/** Feed rows have no authority to admit a run action or to name a transcript. */
export function feedSummary(chat: AccountFeedChat): SessionSummary {
  const step = chat.question ? chat.question.line || QUESTION_WITHOUT_TEXT : chat.step
  return {
    id: chat.id, title: chat.title, kind: "chat", working: chat.working, active: chat.active,
    lifecycleState: chat.active ? "active" : "inactive", lastUpdated: new Date(chat.lastActiveAt).toISOString(),
    awaitingAnswer: !!chat.question, totalsLoading: false,
    ...(chat.diffStats === undefined ? {} : { diffStats: chat.diffStats }),
    ...(step === undefined ? {} : { step }),
  }
}

type GroupSource = Pick<AccountSessions, "projects" | "pinned">
type OwnCatalog = Pick<ClientViewState, "sessions" | "needsYou" | "turns">

/** A row of the attached project's own catalog as the feed states a chat. */
function ownChat({ session, stopped, unread, lastActiveAt }: SessionRow, openedAt: number | undefined): AccountFeedChat {
  const { id, title, shortTitle, active, working, step, diffStats, notices } = session
  return {
    id, title, active, working, unread, lastActiveAt,
    ...(shortTitle === undefined ? {} : { shortTitle }),
    ...(diffStats === undefined ? {} : { diffStats }),
    ...(stopped === undefined ? {} : { stopped }),
    ...(notices?.some(notice => notice.severity === "error") ? { error: true as const } : {}),
    ...(openedAt === undefined ? step === undefined ? {} : { step } : { question: { openedAt, ...(step === undefined ? {} : { line: step }) } }),
  }
}

const sameRows = (held: readonly SessionRow[], next: readonly SessionRow[]) => held.length === next.length && held.every((row, index) => row === next[index])

/** The attached project with the chats of its own catalog, for as long as the
 *  feed names the project and has not listed them. Its rows are on screen
 *  then, so the list keeps them under their project. */
function createOwnProject(attached: () => FeedProjectChats | undefined, catalog: () => OwnCatalog) {
  const unlisted = createMemo(() => { const project = attached(); return project !== undefined && project.chats.kind !== "listed" })
  const rows = createMemo<readonly SessionRow[]>(held => {
    if (!unlisted()) return []
    const { sessions, needsYou, turns } = catalog()
    return layoutSessionRows(sessions, needsYou, turns, false, held)
  }, [], { equals: sameRows })
  const opened = createMemo(() => new Map(unlisted() ? catalog().needsYou.rows.flatMap(need => need.kind === "question" ? [[need.sessionId, need.since] as const] : []) : []))
  const chats = mapArray(rows, row => {
    const openedAt = createMemo(() => opened().get(row.session.id))
    return createMemo(() => ownChat(row, openedAt()))
  })
  return createMemo((): FeedProjectChats | undefined => {
    const project = attached()
    const listed = chats().map(read => read())
    return project && listed.length > 0 ? { ...project, chats: { kind: "listed" }, listed, listedCount: listed.length } : undefined
  })
}

/** Each retained project view owns its pin subscription, so replacing a
 *  sibling cannot unsubscribe it. */
export function createAccountGroups(account: GroupSource | undefined, local: () => string | undefined, catalog: () => OwnCatalog) {
  if (!account) return () => undefined
  const attached = createMemo(() => account.projects().find(({ id }) => id === local()))
  const own = createOwnProject(attached, catalog)
  const projects = createMemo(() => {
    const standIn = own()
    return standIn ? account.projects().map(project => project.id === standIn.id ? standIn : project) : account.projects()
  })
  const labels = createMemo(() => {
    const counts = new Map<string, number>()
    for (const { label } of projects()) counts.set(label, (counts.get(label) ?? 0) + 1)
    return counts
  })
  const filed = mapArray(projects, project => {
    const duplicate = createMemo(() => labels().get(project.label) !== 1)
    // Roots never reach this client. Distinguish equal names by stable IDs.
    return createMemo(() => groupAccountProject(duplicate()
      ? { ...project, label: `${project.id.slice(-6)} · ${project.label}` }
      : project, account.pinned))
  })
  const groups = createMemo(() => filed().map(read => read()))
  const localRecent = createMemo(() => groups().find(group => group.project.id === local())?.recent)
  const positions = createMemo(() => new Map(localRecent()?.map((entry, index) => [entry.row.id, index] as const)))
  // An unchanged chat can outlive many project snapshots. Only its filed
  // entry can retain the whole project, never the chat itself.
  const rows = new WeakMap<AccountFeedChat, SessionRow>()
  const chats = new WeakMap<AccountListedChat, Extract<ListItem, { kind: "chat" }>>()
  return createMemo(() => Object.assign(combineAccountSessions(groups(), true), { positions: positions(), rows, chats }))
}

interface ItemSource {
  groups: ReturnType<typeof createAccountGroups>
  local: string | undefined
  scope(): string | undefined
  previewSize(): number | undefined
}

/** Whether a chat in the list's scope has a title that `filter` matches. */
export function hasTitleMatch(browser: ItemSource, filter: string): boolean {
  const groups = browser.groups()
  const scope = browser.scope()
  const matches = sessionTitleMatcher(filter)
  return groups !== undefined && [groups.needsYou, groups.working, groups.recent].some(entries => entries.some(({ project, row }) =>
    (!scope || project.id === scope) && matches([row.title, row.shortTitle, row.id])))
}

type AccountGroups = NonNullable<ReturnType<ReturnType<typeof createAccountGroups>>>

function chatItem(groups: AccountGroups, entry: AccountListedChat, heading: string | undefined, named: boolean) {
  const { project, row: chat, stopped, group, lastActiveAt } = entry
  const previous = groups.chats.get(entry)
  if (previous && previous.row.heading === heading && previous.named === named) return previous
  const held = groups.rows.get(chat)
  const row: SessionRow = held && held.heading === heading ? held : {
    session: feedSummary(chat), group, heading, stopped, lastActiveAt, unread: chat.unread,
    error: chat.error,
  }
  const item = { key: chatKey(entry.key), kind: "chat" as const, project, row, named, resumable: chat.resumable === true }
  groups.rows.set(chat, row)
  groups.chats.set(entry, item)
  return item
}

/** The chat of `key` as the feed lists it now, also when the preview of its project leaves it out. */
export function listedItem(groups: AccountGroups | undefined, key: string): ListItem | undefined {
  const entry = groups && [groups.needsYou, groups.working, ...groups.projects.map(({ recent }) => recent)].flatMap(entries => entries.find(listed => chatKey(listed.key) === key) ?? [])[0]
  return entry && chatItem(groups, entry, undefined, false)
}

/** What an item stands under: the heading of its project, or of its group. */
const blockOf = (item: ListItem) => item.kind === "project" ? item.key : item.row.group === "Recent" && item.project ? `project:${item.project.id}` : item.row.group

/** `next` in the places of `shown`, while the controls of the row `open` show (PI-INTERACTION-062). Each row on screen
 *  shows what it is now, where it stood: its heading, group and project tag stay, because they set its height. A row
 *  above `open` that left keeps its empty place. New rows come under their own heading where that ends below `open`, and
 *  the rest wait until the list files its rows again. `find` answers a chat that is still listed but not in `next`. */
export function keepPlaces(shown: readonly ListItem[], next: readonly ListItem[], open: string, find: (key: string) => ListItem | undefined): ListItem[] {
  const at = shown.findIndex(({ key }) => key === open)
  const now = new Map(next.map(item => [item.key, item]))
  const items = shown.flatMap((was, index): ListItem[] => {
    const above = at === -1 || index < at
    const is = now.get(was.key) ?? find(was.key)
    if (!is) return above ? [was.gone ? was : { ...was, gone: true }] : []
    if (is.kind === "project" || was.kind === "project") return [above && !was.gone ? was : is]
    const { heading, group } = was.row
    if (is.named === was.named && is.row.heading === heading && is.row.group === group) return [is]
    // An unchanged chat keeps its item, so that a publication draws only the rows that changed.
    const { session, stopped, unread, lastActiveAt } = was.row
    if (!was.gone && was.project === is.project && was.resumable === is.resumable && session === is.row.session && stopped === is.row.stopped && unread === is.row.unread && lastActiveAt === is.row.lastActiveAt) return [was]
    return [{ ...is, named: was.named, row: { ...is.row, heading, group } }]
  })
  // A row outside the sequence stands below all of it, so nothing new may come above that row.
  if (at === -1) return items
  const openAt = items.findIndex(({ key }) => key === open)
  const placed = new Set(shown.map(({ key }) => key))
  for (const item of next) {
    if (placed.has(item.key)) continue
    const block = blockOf(item)
    const last = items.findLastIndex(entry => blockOf(entry) === block)
    if (last === -1) items.push(item.row && item.row.heading === undefined && item.row.group !== "Recent" ? { ...item, row: { ...item.row, heading: item.row.group } } : item)
    else if (item.kind === "chat" && last >= openAt) items.splice(last + 1, 0, item.row.heading === undefined ? item : { ...item, row: { ...item.row, heading: undefined } })
  }
  return items
}

/** A single keyed sequence lets a chat move between sections without remounting. */
export function accountItems(browser: ItemSource, selected: string | undefined, filter: string): ListItem[] {
  const groups = browser.groups()
  if (!groups) return []
  const scope = browser.scope()
  const query = filter.trim()
  const matches = sessionTitleMatcher(query)
  const items: ListItem[] = []
  const add = (entry: AccountListedChat, heading?: string) => { items.push(chatItem(groups, entry, heading, !scope && (!!query || entry.group !== "Recent"))) }
  const section = (entries: readonly AccountListedChat[]) => {
    let first = true
    for (const entry of entries) {
      if (scope && entry.project.id !== scope) continue
      const chat = entry.row
      if (query && !matches([chat.title, chat.shortTitle, chat.id])) continue
      add(entry, first ? entry.group : undefined)
      first = false
    }
  }
  section(groups.needsYou)
  section(groups.working)
  if (scope) section(groups.projects.find(group => group.project.id === scope)?.recent ?? [])
  else if (query) section(groups.recent)
  else {
    const limit = browser.previewSize() ?? SESSION_LIST_PREVIEWS[0]
    for (const { project, recent } of groups.projects) {
      const heading = items.length
      let shown = 0
      for (const entry of recent) {
        if (shown >= limit && !entry.pinned && !entry.row.active) break
        add(entry)
        shown++
      }
      const index = project.id === browser.local && selected !== undefined ? groups.positions.get(selected) : undefined
      if (index !== undefined && index >= shown) {
        add(recent[index]!)
        shown++
      }
      items.splice(heading, 0, { key: `project:${project.id}`, kind: "project", project, more: shown < recent.length })
    }
  }
  return items
}
