import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { acquireConversationSearchIndex } from "../../../../../src/infra/substrate/store/conversation-fts.js"
import { resolveConversationSearchDbFile, resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import type { AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { ChildSessionConversation } from "../../../../../src/orchestration/module-contract/module-seams.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"
import { createConversationRecall } from "../../../../../src/orchestration/session/conversation-records/conversation-recall.js"

/** A durable event store and conversation search index in `projectRoot`, whose children write real conversation trees. */
export function createDurableHarness(projectRoot: string) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectRoot))
  const sessionId = "durable-subagent-session"
  const writer = asAsyncEventWriter(store)
  const index = acquireConversationSearchIndex(resolveConversationSearchDbFile(projectRoot), asAsyncEventReadSurface(store), [])
  const createChildConversation = (childRunId: string): ChildSessionConversation =>
    createConversationTreeWriterController({
      conversationId: childRunId,
      sessionId,
      projectRoot,
      store: asAsyncEventReadSurface(store),
      projectionReader: asAsyncEventReadSurface(store),
      writer,
      recall: createConversationRecall({ conversationId: childRunId, store: asAsyncEventReadSurface(store), index, sessions: async () => [] }),
    })
  return {
    projectRoot,
    store,
    sessionId,
    createChildConversation,
    async close() {
      await index.dispose()
      store.close()
    },
  }
}

export function notificationRegistry() {
  const notifications: string[] = []
  const next = Promise.withResolvers<string>()
  return {
    notifications,
    next: next.promise,
    backgroundTasks: createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: (text) => {
        notifications.push(text)
        next.resolve(text)
      },
    }),
  }
}

export function completed(): AgentRunResult {
  return { servedRequests: 0, durationMs: 1, providerSessionKey: "fake-provider-session", terminal: { kind: "completed" } }
}

export function childId(acknowledgement: { content: string }): string {
  const parsed: unknown = JSON.parse(acknowledgement.content)
  if (typeof parsed !== "object" || parsed === null || !("id" in parsed)) throw new Error("expected child id")
  return String(parsed.id)
}
