import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { MessageEntry } from "../conversation-entry-types.js"

// A canonical message becomes a conversation entry here, the one place that
// decides its persisted shape.

function persistedMessage(message: ConversationMessage): MessageEntry["message"] {
  switch (message.kind) {
    case "toolResult":
      // Tool output parts persist verbatim; schema validates the shape on load.
      return {
        kind: "toolResult",
        toolUseId: message.toolUseId,
        content: message.content,
        ...(message.isError ? { isError: true } : {}),
        ...(message.interrupted ? { interrupted: true } : {}),
        ...(message.blocked ? { blocked: true } : {}),
        ...(message.executionDirectory !== undefined ? { executionDirectory: message.executionDirectory } : {}),
        ...(message.toolState ? { toolState: message.toolState } : {}),
      };
    case "system":
      return {
        kind: "system",
        content: message.content,
        ...(message.mutationEvidence ? { mutationEvidence: message.mutationEvidence } : {}),
        ...(message.contentRepair ? { contentRepair: message.contentRepair } : {}),
      };
    case "compactionSummary":
      return { kind: "compactionSummary", content: message.content };
    case "assistant":
      return {
        kind: "assistant",
        content: message.content,
        ...(message.incomplete === true ? { incomplete: true } : {}),
        // Serving attribution travels with the content so the same-provider
        // replay gates still hold after a rebuild (a message without it is
        // treated as cross-provider and its opaque blocks are downgraded).
        ...(message.accessProvider ? { accessProvider: message.accessProvider } : {}),
        ...(message.provider ? { provider: message.provider } : {}),
        ...(message.api ? { api: message.api } : {}),
        ...(message.model ? { model: message.model } : {}),
        ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
        ...(message.stopReason ? { stopReason: message.stopReason } : {}),
        ...(message.responseId ? { responseId: message.responseId } : {}),
        ...(message.reasoningEffort ? { reasoningEffort: message.reasoningEffort } : {}),
        ...(message.reasoningTokens !== undefined ? { reasoningTokens: message.reasoningTokens } : {}),
      };
    case "user":
      return {
        kind: "user",
        content: message.content,
        ...(message.origin ? { origin: message.origin } : {}),
        ...(message.producer ? { producer: message.producer } : {}),
        ...(message.invocation ? { invocation: message.invocation } : {}),
        ...(message.submissionIds?.length ? { submissionIds: message.submissionIds } : {}),
        ...(message.replyRequired === true ? { replyRequired: true } : {}),
        ...(message.runtimeNotice === true ? { runtimeNotice: true } : {}),
        ...(message.framing ? { framing: message.framing } : {}),
      };
  }
}

/** The display-only flag travels on the message but persists at the entry
 *  level, where every reader (context rebuild, recall, FTS) already checks it. */
function displayOnlyEntry(message: ConversationMessage): boolean {
  return message.kind === "system" && message.displayOnly === true;
}

export async function createConversationMessageEntries(
  messages: readonly ConversationMessage[],
  parentId: string | null,
  allocateId: () => string | Promise<string>,
  now: () => string,
): Promise<MessageEntry[]> {
  const entries: MessageEntry[] = [];
  let nextParentId = parentId;
  for (const message of messages) {
    const entry = createConversationMessageEntry(message, await allocateId(), nextParentId, now());
    nextParentId = entry.id;
    entries.push(entry);
  }
  return entries;
}

/** Prepares one canonical message for synchronous atomic recovery publication. */
export function createConversationMessageEntry(message: ConversationMessage, id: string, parentId: string | null, timestamp: string): MessageEntry {
  return { kind: "message", id, parentId, timestamp, message: persistedMessage(message), ...(displayOnlyEntry(message) ? { displayOnly: true } : {}) };
}

