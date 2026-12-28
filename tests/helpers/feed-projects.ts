import type { FeedProjectChats } from "../../src/protocol/client/session/account-feed-reader.js"
import { compareNeedingChats, needGroups, needKind, needsPerson } from "../../src/protocol/client/session/needing-chats.js"
import type { AccountFeedChat } from "../../src/protocol/rpc/account-feed.js"
import type { SessionCatalogRow } from "../../src/protocol/runtime/app-service-types.js"

/** One chat of the account feed, at rest and read. */
export function feedChat(id: string, fields: Partial<AccountFeedChat> = {}): AccountFeedChat {
  return { id, title: id, lastActiveAt: 1, active: false, working: false, unread: false, ...fields }
}

/** A project as the feed reader answers it, asleep and listed unless `fields` says otherwise. */
export function feedProject(id: string, listed: readonly AccountFeedChat[], fields: Partial<Omit<FeedProjectChats, "id" | "listed" | "listedCount" | "needing">> = {}): FeedProjectChats {
  const root = fields.root ?? `/work/${id}`
  const needing = listed.filter(needsPerson).toSorted(compareNeedingChats)
  return {
    id, root, label: root.split("/").at(-1) ?? id, lastUsedAt: 1, state: { kind: "asleep" }, attended: false, chats: { kind: "listed" }, ...fields,
    listed, listedCount: listed.length, needing: { groups: needGroups([...Map.groupBy(needing, needKind).values()]), count: needing.length, first: needing[0], get: (chatId) => needing.find((chat) => chat.id === chatId), has: (chatId) => needing.some((chat) => chat.id === chatId), from: (comes) => needing.find(comes) },
  }
}

/** The feed's row of a chat whose catalog row a test states. */
export function feedChatOf(row: Pick<SessionCatalogRow, "id" | "title" | "lastUpdated" | "lifecycleState">, fields: Partial<AccountFeedChat> = {}): AccountFeedChat {
  return feedChat(row.id, { title: row.title, lastActiveAt: Date.parse(row.lastUpdated), active: row.lifecycleState === "active", ...fields })
}
