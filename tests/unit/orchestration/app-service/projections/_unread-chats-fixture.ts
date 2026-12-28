import { afterEach } from "bun:test"
import { join, resolve as resolvePath } from "node:path"
import { createUnreadChatsProjection, type UnreadChatsProjectionDeps } from "../../../../../src/orchestration/app-service/projections/unread-chats-projection.js"
import { parseSessionFact } from "../../../../../src/orchestration/session/persistence/session-fact-registry.js"
import type { ChatReadRecordedFact } from "../../../../../src/orchestration/session/persistence/chat-read-receipt-facts.js"
import { parseProjectionFact } from "../../../../../src/infra/substrate/projection/event-projection.js"
import { turnEndEntryId } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { chatEntriesFacts } from "../../../../../src/orchestration/session/conversation/conversation-facts.js"
import type { ConversationEntry } from "../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, type AsyncEventStateReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { ChatTurnEnding } from "../../../../../src/protocol/session/chat-settlement-protocol-types.js"
import { readNewestPerAggregate } from "../../../../../src/orchestration/app-service/project-state/project-state-newest-reads.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

/** A factory for open stores that the calling test file owns. Each is closed
 *  and removed after the case that opened it. Call it once at the top level of
 *  the file, because it registers hooks in that scope. */
export function chatStores() {
  const createDirectory = temporaryDirectories()
  const opened: LocalSqliteEventStore[] = []
  afterEach(() => { for (const store of opened.splice(0)) store.close() })
  return () => {
    const path = join(createDirectory("flywheel-unread-chats-"), "flywheel.sqlite")
    const store = createSqliteEventStore(path)
    opened.push(store)
    return { store, path }
  }
}

let clock = 1_000

export function sessionFact(store: LocalSqliteEventStore, sessionId: string, type: string, payload: { readonly [field: string]: unknown }): StoredFact {
  return store.append({ aggregateId: `session:${sessionId}`, sessionId, type, version: 1, actor: "flywheel", timestamp: clock++, payload })
}

export const started = (store: LocalSqliteEventStore, sessionId: string) => sessionFact(store, sessionId, "chat.turn.started", { conversationId: `conv-${sessionId}` })

export function stopped(store: LocalSqliteEventStore, sessionId: string, answer?: { readonly entryId: string; readonly firstLine: string }, ending: ChatTurnEnding = { kind: "completed" }): StoredFact {
  return sessionFact(store, sessionId, "chat.turn.stopped", { conversationId: `conv-${sessionId}`, ending, ...(answer ? { finalEntryId: answer.entryId, firstLine: answer.firstLine } : {}) })
}

/** A change of the chat's lifecycle, which no turn or receipt causes. */
export const lifecycleChanged = (store: LocalSqliteEventStore, sessionId: string, lifecycleState: "active" | "inactive") => sessionFact(store, sessionId, "session.lifecycle.changed", { lifecycleState, lastUpdated: new Date(clock).toISOString() })

// The startup boundary records only a canonical directory, and "/workspace"
// is not one on Windows, where it resolves onto the current drive.
const EXECUTION_CWD = resolvePath("/workspace")

/** A session's creation, as the metadata store records it. */
export function created(store: LocalSqliteEventStore, sessionId: string, kind: "chat" | "subagent" = "chat"): StoredFact {
  const at = new Date(clock).toISOString()
  return store.append({
    aggregateId: `session:${sessionId}`, sessionId, type: "session.created", version: 6, actor: "flywheel", timestamp: clock++,
    payload: { label: sessionId, lastUpdated: at, createdAt: at, lifecycleState: "inactive", kind, command: kind, conversationId: `conv-${sessionId}`, executionCwd: EXECUTION_CWD, ...(kind === "subagent" ? { launchedFrom: { parentSessionId: "parent" } } : {}) },
  })
}

let entryCount = 0
/** One entry batch of the chat's conversation: an assistant answer, or the
 *  entry that `kind` names: a compaction, or the record of the person's
 *  interrupt. */
export function appended(store: LocalSqliteEventStore, sessionId: string, kind: "assistant" | "compaction" | "cut" = "assistant", text = "Working."): StoredFact & { readonly entryId: string } {
  const timestamp = "2026-11-26T00:00:00.000Z"
  const entryId = kind === "cut" ? turnEndEntryId({ reason: "paused", pausedBy: "person" }, `cut-${++entryCount}`) : `entry-${++entryCount}`
  const entry: ConversationEntry = kind === "assistant"
    ? { kind: "message", id: entryId, parentId: null, timestamp, message: { kind: "assistant", content: [{ type: "text", text }] } }
    : kind === "cut"
      ? { kind: "message", id: entryId, parentId: null, timestamp, displayOnly: true, message: { kind: "system", content: "Interrupted." } }
      : { kind: "compaction", id: entryId, parentId: null, timestamp, mode: "reset", sourceLeafId: "entry-0", tokensBefore: 10, tokensAfter: 5 }
  const [fact] = chatEntriesFacts(`conv-${sessionId}`, [entry])
  return { ...store.append({ ...fact, aggregateId: `conversation:conv-${sessionId}`, sessionId, timestamp: clock++ }), entryId }
}

export function receipts(store: LocalSqliteEventStore, sessionId?: string) {
  return store.read({ types: ["chat.read.recorded"], ...(sessionId ? { aggregateId: `session:${sessionId}` } : {}) }).map((fact) => ({ sessionId: fact.sessionId, ...parseProjectionFact(fact, parseSessionFact<ChatReadRecordedFact>).payload }))
}

/** A client connection, by identity. */
export interface Connection { readonly connection?: never }
type Projection = ReturnType<typeof createUnreadChatsProjection<Connection>>
export const presence = (projection: Projection, connection: Connection, sessionId: string | undefined) => projection.dispatch({ type: "chat.presence", ...(sessionId === undefined ? {} : { sessionId }) }, connection)
export const mark = (projection: Projection, sessionId: string, read: boolean) => projection.dispatch({ type: read ? "chat.mark_read" : "chat.mark_unread", sessionId }, undefined)

type Reader = UnreadChatsProjectionDeps["reader"] & Pick<AsyncEventStateReadSurface, "readSlice">
/** The newest reads of the state boundary, through `reader`. */
export const newestThrough = (reader: Pick<AsyncEventStateReadSurface, "readSlice">): UnreadChatsProjectionDeps["readNewest"] => (...args) => readNewestPerAggregate(reader, ...args)

export function project(store: LocalSqliteEventStore, reader: Reader = asAsyncEventReadSurface(store), writer: UnreadChatsProjectionDeps["writer"] = { append: async (event) => store.append(event) }) {
  const patches: RuntimeUiPatchInput[] = []
  const projection = createUnreadChatsProjection<Connection>({
    reader, readNewest: newestThrough(reader), writer, onStored: store.onStored,
    bus: { publish: (patch) => { patches.push(patch) }, snapshotPosition: () => patches.length },
  })
  /** The stopped and unread view; `turns` answers the latest turn times. */
  const view = async () => {
    const { snapshotPosition: _position, turns: _turns, ...rest } = await projection.snapshot()
    return rest
  }
  const turns = async () => (await projection.snapshot()).turns
  const stoppedIds = async () => (await view()).stopped.map((chat) => chat.sessionId)
  return { projection, patches, view, turns, stoppedIds }
}
