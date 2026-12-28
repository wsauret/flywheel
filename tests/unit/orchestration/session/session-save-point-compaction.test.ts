import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types";
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer";
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle";
import type { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import type { CompactionEntry, MessageEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types";
import { estimateConversationTokens, tokenCountingPolicy } from "../../../../src/orchestration/agent-runtime/compaction/token-counter";
import { assistantMessage, createSavePointContext, disposeSavePointContext, type SavePointTestContext } from "./_save-point-fixtures";
import { projectFolders } from "../../../helpers/directories.js";

let ctx: SavePointTestContext;
let tree: ConversationTree;

beforeEach(async () => {
  ctx = await createSavePointContext();
  tree = ctx.tree;
});

afterEach(async () => {
  await disposeSavePointContext(ctx);
});

function createController() {
  return createConversationTreeWriterController({ conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir), store: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store) });
}

function measureWithPrefix(prefixTokens: number) {
  return (messages: readonly import("../../../../src/infra/providers/llm/conversation/conversation-message").ConversationMessage[]) => {
    return prefixTokens + estimateConversationTokens(messages, tokenCountingPolicy("unmapped-model", "anthropic"));
  };
}

async function openExistingTree(): Promise<ConversationTree> {
  const reopened = await tryOpenConversationTree({ conversationId: ctx.conversationId, sessionId: ctx.sessionId, store: asAsyncEventReadSurface(ctx.store) });
  if (!reopened) throw new Error(`expected conversation tree ${ctx.conversationId}`);
  return reopened;
}

describe("ConversationTreeWriterController reset compaction", () => {
  it("requires a leaf, then anchors the counted reset to the post-flush leaf", async () => {
    await tree.dispose();
    const controller = createController();
    try {
      expect(await controller.recordCompaction({
        tokensBefore: 0,
        additions: [],
        after: "continue",
        measureTokensAfter: measureWithPrefix(0),
      })).toBeNull();

      await controller.commitUserTurn("first");
      controller.beginTurn();
      await controller.recordCanonicalMessage(assistantMessage("queued-reply"));
      const result = await controller.recordCompaction({
        tokensBefore: 30_000,
        additions: [],
        after: "continue",
        measureTokensAfter: measureWithPrefix(25_000),
      });
      expect(result?.entryId).toEqual(expect.any(String));
      expect(result?.messages).toEqual([]);
      expect(result?.tokensAfter).toBe(25_000);
    } finally {
      await controller.dispose();
    }
    const reopened = await openExistingTree();
    try {
      const branch = await reopened.getBranch();
      const compaction = branch.find((entry): entry is CompactionEntry => entry.kind === "compaction");
      const messages = branch.filter((entry): entry is MessageEntry => entry.kind === "message");
      expect(messages).toHaveLength(2);
      expect(compaction).toMatchObject({ mode: "reset", tokensAfter: 25_000, sourceLeafId: messages[1]?.id });
    } finally {
      await reopened.dispose();
    }
  });
});
