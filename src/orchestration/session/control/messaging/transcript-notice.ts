import type { AsyncEventStateReadSurface, AsyncEventWriter, GuardedEventStoreAppend } from "../../../../infra/substrate/store/event-store-types.js"
import type { ConversationTree } from "../../conversation/tree/conversation-tree.js"
import { liveSessionControl } from "../live-session-control.js"

/** Adds a transcript-only notice to the chat `chatId`, whose conversation is `tree`, and shows it in the live view.
 *  No model reads it. `commit` completes the notice's appends with the caller's own changes, so the store holds both
 *  or neither; a commit that another writer overtook is prepared again. False when the chat already holds the notice.
 *  Rejects when the store refuses the commit. */
export async function publishTranscriptNotice(
  store: { readonly reader: AsyncEventStateReadSurface; readonly writer: AsyncEventWriter },
  chatId: string,
  tree: ConversationTree,
  notice: { readonly id: string; readonly message: string },
  commit: (appends: readonly GuardedEventStoreAppend[]) => readonly GuardedEventStoreAppend[],
): Promise<boolean> {
  const { id, message } = notice
  const timestamp = new Date().toISOString()
  for (;;) {
    const appends = await tree.prepareDisplayNoticeAppend(id, message, timestamp)
    if (appends.length === 0) return false
    try {
      const result = await store.writer.appendBatchGuarded(commit(appends))
      if (result.kind === "conflict") continue
    } catch (cause) {
      if (await tree.getEntry(id)) return false
      throw cause
    }
    liveSessionControl(store.reader, chatId)?.publishCommittedNotice?.({ id, message, timestamp: Date.parse(timestamp) })
    return true
  }
}
