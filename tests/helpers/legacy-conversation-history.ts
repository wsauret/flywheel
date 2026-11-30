import type { AsyncEventWriter } from "../../src/infra/substrate/store/event-store-types.js"
import type { ConversationEntry } from "../../src/orchestration/session/conversation/conversation-entry-types.js"
import { chatEntriesFacts } from "../../src/orchestration/session/conversation/conversation-facts.js"

/** Stores `entries` as raw entry facts, below the write gate
 *  (ARCH-SESSIONS-053), as a build before 2026-11-30 stored the damage that
 *  the history correction owner now corrects. */
export async function appendBelowWriteGate(
  writer: Pick<AsyncEventWriter, "append">,
  target: { readonly conversationId: string; readonly sessionId: string },
  entries: readonly ConversationEntry[],
): Promise<void> {
  for (const fact of chatEntriesFacts(target.conversationId, entries)) {
    await writer.append({ aggregateId: `conversation:${target.conversationId}`, sessionId: target.sessionId, timestamp: Date.now(), ...fact })
  }
}
