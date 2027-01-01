import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types"
import type { SessionInputProducer } from "../../../../../../src/infra/substrate/events/chat-input"
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { ConversationEntry } from "../../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import type { CommittedTree } from "../../../../../../src/orchestration/session/conversation/conversation-projection.js"
import { createConversationMessageEntry } from "../../../../../../src/orchestration/session/conversation/tree/conversation-message-entry.js"
import type { DispatchedToolContext } from "../../../../../../src/orchestration/agent-runtime/tools/types"
import { decodeQueuedUserInputCell, QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../../../src/orchestration/session/conversation/queued-user-inputs"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager"
import { createSessionMessaging } from "../../../../../../src/orchestration/session/control/messaging/session-messaging"
import { makeDepsWithStore, makeTmpDir } from "../../_session-manager-fixtures"
import { unusedChildSessionControl } from "../../../../../helpers/child-session-control.js"
import { countStateRequests } from "../../../../../helpers/state-requests"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js";
import { projectFolders } from "../../../../../helpers/directories.js";

export function project() {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  const reader = counter.reader
  const messaging = createSessionMessaging({ manager, projectionReader: reader, eventWriter: asAsyncEventWriter(store) }, unusedChildSessionControl())
  const producers = (sessionId: string): SessionInputProducer[] => store.readInFlight(sessionId, QUEUED_USER_INPUT_IN_FLIGHT_KIND)
    .flatMap((row) => {
      const producer = decodeQueuedUserInputCell(row, sessionId)?.producer
      return producer?.kind === "session" ? [producer] : []
    })
  return { root, store, manager, reader, messaging, producers, counter }
}

/** The held tree of a sender that read `history`, where "reset" is a context reset. */
function treeOf(history: readonly (ConversationMessage | "reset")[]): CommittedTree {
  const timestamp = "2026-12-24T00:00:00.000Z"
  const entries = history.map((item, index): ConversationEntry => {
    const base = { id: `entry-${index}`, parentId: index === 0 ? null : `entry-${index - 1}`, timestamp }
    return item === "reset"
      ? { ...base, kind: "compaction", mode: "reset", sourceLeafId: `entry-${index - 1}`, tokensBefore: 10, tokensAfter: 1 }
      : { ...createConversationMessageEntry(item, base.id, base.parentId, timestamp) }
  })
  return { leafId: entries.at(-1)?.id ?? null, entriesById: Object.fromEntries(entries.map((entry) => [entry.id, entry])) }
}

export function context(sessionId: string, toolUseId: string, history: readonly (ConversationMessage | "reset")[] = [], hop = 0): DispatchedToolContext {
  return dispatchedToolContext({
    executionCwd: "/scratch",
    userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    artifactScopeId: sessionId,
    retrievalSessionId: sessionId,
    sessionId,
    conversationId: `${sessionId}-conversation`,
    toolUseId,
    turnHop: () => hop,
    committedTree: async () => treeOf(history),
  })
}
