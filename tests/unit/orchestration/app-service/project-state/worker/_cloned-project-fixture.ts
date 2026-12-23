/** A move of a chat to `directory`, as the batch of a tool result records it. */
export function buildChatExecutionDirectoryMoved(chat: { readonly sessionId: string; readonly conversationId: string }, directory: string) {
  return {
    aggregateId: `conversation:${chat.conversationId}`, sessionId: chat.sessionId, timestamp: Date.now(), actor: "flywheel",
    type: "chat.execution_directory.moved", version: 1,
    payload: { conversationId: chat.conversationId, moves: [{ entryId: "moved-by", directory }] },
  }
}
