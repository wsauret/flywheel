import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { CREATED_STATE_EPOCH } from "../../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { chatEntriesFacts } from "../../../../../src/orchestration/session/conversation/conversation-facts.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

// Session metadata states a canonical directory, which "/workspace" is not on Windows.
const EXECUTION_CWD = resolve("/workspace")

/** The project at `projectRoot`, whose store another process writes: each
 *  `write` opens the store, appends, and closes it again. */
export function chatStore(projectRoot: string) {
  const file = resolveEventStoreDbFile(projectStateDir(projectRoot))
  let clock = 1_000
  function writer(store: LocalSqliteEventStore) {
    const append = (sessionId: string, type: string, payload: { readonly [field: string]: unknown }, version = 1) =>
      store.append({ aggregateId: `session:${sessionId}`, sessionId, type, version, actor: type === "agent_input.answered" || type === "chat.read.recorded" ? "user" : type === "agent_input.requested" ? "agent" : "flywheel", timestamp: clock++, payload })
    const at = () => new Date(clock).toISOString()
    return {
      store,
      create: (sessionId: string, kind: "chat" | "subagent" = "chat") => append(sessionId, "session.created", {
        label: sessionId, lastUpdated: at(), createdAt: at(), lifecycleState: "active", kind, command: kind, conversationId: `conv-${sessionId}`, executionCwd: EXECUTION_CWD,
        ...(kind === "subagent" ? { launchedFrom: { parentSessionId: "parent", toolUseId: "tool" } } : {}),
      }, 6),
      rename: (sessionId: string, label: string, userNamed = false) => append(sessionId, "session.label.updated", { label, shortLabel: label, name: label, lastUpdated: at(), ...(userNamed ? { userNamed: true } : {}) }),
      close: (sessionId: string) => append(sessionId, "session.lifecycle.changed", { lifecycleState: "inactive", lastUpdated: at() }),
      remove: (sessionId: string) => append(sessionId, "session.deleted", { lastUpdated: at() }),
      start: (sessionId: string) => append(sessionId, "chat.turn.started", { conversationId: `conv-${sessionId}` }),
      stop: (sessionId: string, answer: string) => append(sessionId, "chat.turn.stopped", { conversationId: `conv-${sessionId}`, ending: { kind: "completed" }, finalEntryId: answer, firstLine: `${answer}.` }),
      read: (sessionId: string, answer: string) => append(sessionId, "chat.read.recorded", { readThrough: store.currentPosition(), finalEntryId: answer, cause: "marked_read" }),
      ask: (sessionId: string, id: string, question = "Continue?") => append(sessionId, "agent_input.requested", { interactionId: id, conversationId: `conv-${sessionId}`, toolUseId: id, request: [{ question, choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }] }, 3),
      answer: (sessionId: string, id: string) => append(sessionId, "agent_input.answered", { interactionId: id, answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "yes" }], text: "Yes" } } }, 3),
      say(sessionId: string, entryId: string) {
        const [fact] = chatEntriesFacts(`conv-${sessionId}`, [{ kind: "message", id: entryId, parentId: null, timestamp: at(), message: { kind: "assistant", content: [{ type: "text", text: "Working." }] } }])
        return store.append({ ...fact, aggregateId: `conversation:conv-${sessionId}`, sessionId, timestamp: clock++ })
      },
    }
  }
  /** Runs SQL as a maintenance job or another release does. */
  function sql(statement: string): void {
    const db = new Database(file)
    try { db.exec(statement) } finally { db.close() }
  }
  return {
    file,
    write(change: (writer: ReturnType<typeof chatStoreWriter>) => void): void {
      if (!existsSync(file)) {
        mkdirSync(join(projectRoot, ".flywheel"), { recursive: true, mode: 0o700 })
        sql(`pragma user_version = ${CREATED_STATE_EPOCH}`)
      }
      const store = createSqliteEventStore(file)
      try { change(writer(store)) } finally { store.close() }
    },
    sql,
    /** Leaves the store as an older release does when a reader is connected at its close. */
    leaveInWalMode(): void {
      sql("pragma journal_mode = wal")
      for (const suffix of ["-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true })
    },
  }
  function chatStoreWriter(store: LocalSqliteEventStore) { return writer(store) }
}
