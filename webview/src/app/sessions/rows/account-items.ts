import { createMemo, mapArray } from "solid-js"
import { sessionTitleMatcher } from "../../../../../src/protocol/client/session/session-search.js"
import type { AccountFeedChat } from "../../../../../src/protocol/rpc/account-feed.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { combineAccountSessions, groupAccountProject, type AccountListedChat } from "../../../../../src/protocol/client/session/session-list-groups.js"
import { SESSION_LIST_PREVIEWS } from "../../../../../src/protocol/settings/setting-catalog.js"
import { QUESTION_WITHOUT_TEXT, type SessionSummary } from "../../../client/session/view-state.js"
import type { AccountSessions } from "../../../client/session/account/account-sessions.js"
import type { SessionRow } from "./session-rows.js"

type AccountItem =
  /** `more` says that the project holds sessions that its preview leaves out. */
  | { key: string; kind: "project"; project: FeedProjectChats; more: boolean; row?: never; named?: never; resumable?: never }
  | { key: string; kind: "chat"; project: FeedProjectChats; row: SessionRow; named: boolean; resumable: boolean; more?: never }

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

/** Each retained project view owns its pin subscription, so replacing a
 *  sibling cannot unsubscribe it. */
export function createAccountGroups(account: GroupSource | undefined, local: () => string | undefined) {
  if (!account) return () => undefined
  const labels = createMemo(() => {
    const counts = new Map<string, number>()
    for (const { label } of account.projects()) counts.set(label, (counts.get(label) ?? 0) + 1)
    return counts
  })
  const filed = mapArray(account.projects, project => {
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
  const chats = new WeakMap<AccountListedChat, Extract<AccountItem, { kind: "chat" }>>()
  return createMemo(() => Object.assign(combineAccountSessions(groups(), true), { positions: positions(), rows, chats }))
}

interface ItemSource {
  groups: ReturnType<typeof createAccountGroups>
  local: string | undefined
  scope(): string | undefined
  filter(): string
  previewSize(): number | undefined
}

/** A single keyed sequence lets a chat move between sections without remounting. */
export function accountItems(browser: ItemSource, selected: string | undefined): AccountItem[] {
  const groups = browser.groups()
  if (!groups) return []
  const scope = browser.scope()
  const query = browser.filter().trim()
  const matches = sessionTitleMatcher(query)
  const items: AccountItem[] = []
  const add = (entry: AccountListedChat, heading?: string) => {
    const { project, row: chat, stopped, group, lastActiveAt } = entry
    const named = !scope && (!!query || group !== "Recent")
    const previous = groups.chats.get(entry)
    if (previous && previous.row.heading === heading && previous.named === named) {
      items.push(previous)
      return
    }
    const held = groups.rows.get(chat)
    const row: SessionRow = held && held.heading === heading ? held : {
      session: feedSummary(chat), group, heading, stopped, lastActiveAt, unread: chat.unread,
      error: chat.error,
    }
    const item = { key: `chat:${entry.key}`, kind: "chat" as const, project, row, named, resumable: chat.resumable === true }
    groups.rows.set(chat, row)
    groups.chats.set(entry, item)
    items.push(item)
  }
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
