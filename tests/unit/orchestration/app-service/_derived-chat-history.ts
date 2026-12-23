import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createConversationTree, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { FIXTURE_EXECUTION_CWD } from "../../../helpers/directories.js"
import { createMutationEvidenceRecovery } from "../../../../src/orchestration/session/history/mutation-evidence-recovery.js"
import { testSessionDetailProjection } from "../../../helpers/session-detail-projection.js"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { chatEntry } from "./_frontend-projection-fixtures.js"
import { countStateRequests, type StateRequestCounter } from "../../../helpers/state-requests.js"

export async function openExistingTree(options: Parameters<typeof tryOpenConversationTree>[0]) {
  const tree = await tryOpenConversationTree(options)
  if (!tree) throw new Error(`expected conversation tree ${options.conversationId}`)
  return tree
}

/** Runs `run` over the detail projection of a stored chat that holds `messages`. With `live`, the chat is open and its
 *  live tail is those rows. `requests` counts the durable reads of the projection. */
export async function withDerivedChatHistory(
  messages: readonly ConversationMessage[],
  run: (projection: ReturnType<typeof testSessionDetailProjection>, store: ReturnType<typeof createSqliteEventStore>, requests: Pick<StateRequestCounter, "take">) => Promise<void>,
  live?: () => readonly AnyBlock[],
): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "flywheel-output-history-deferral-"))
  const store = createSqliteEventStore(join(tmpDir, "flywheel.sqlite"))
  try {
    const tree = await createConversationTree({ conversationId: "conv-1", sessionId: "session-1", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    const appended = messages.length > 0 ? await tree.appendMessages(messages) : { kind: "committed" }
    tree.dispose()
    if (appended.kind !== "committed") throw new Error(`tree append failed: ${appended.kind}`)

    const requests = countStateRequests(createMutationEvidenceRecovery(asAsyncEventReadSurface(store), asAsyncEventWriter(store)).reader)
    const recovered = requests.reader
    const projection = testSessionDetailProjection({ projectRoot: FIXTURE_EXECUTION_CWD,
      sessionStore: { get: () => live ? chatEntry({ outputBlocks: () => [...live()] }) : undefined },
      manager: { read: async () => durableSession() },
      reader: recovered,
      projectionReader: recovered,
    })
    try {
      await run(projection, store, requests)
    } finally {
      await projection.dispose()
    }
  } finally {
    store.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function durableSession() {
  return {
    label: "Session",
    lastUpdated: "2026-01-01T00:00:00.000Z",
    lifecycleState: "inactive" as const,
    name: "Session",
    kind: "chat" as const,
    command: "chat" as const,
    conversationId: "conv-1",
    executionCwd: FIXTURE_EXECUTION_CWD,
  }
}
