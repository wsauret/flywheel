import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { asAsyncEventReadSurface, asAsyncEventWriter, CorruptEventRowError } from "../../../../src/infra/substrate/store/event-store-types";
import { createConversationTreeWriter } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-writer";
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle";
import type { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import {
  assistantMessage,
  assistantToolUseMessage,
  createSavePointContext,
  disposeSavePointContext,
  readEntries,
  toolResultMessage,
  userMessage,
  type SavePointTestContext,
} from "./_save-point-fixtures";

let ctx: SavePointTestContext;
let tree: ConversationTree;

beforeEach(async () => {
  ctx = await createSavePointContext();
  tree = ctx.tree;
});

afterEach(async () => {
  await disposeSavePointContext(ctx);
});

function conversationFacts(): string[] {
  return ctx.store.read({ aggregateId: `conversation:${ctx.conversationId}` }).map((event) => event.type);
}

describe("a turn in progress", () => {
  it("costs no durable fact until its save point", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    const afterUserTurn = conversationFacts().length;

    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("t1"));
    await writer.enqueueMessage(toolResultMessage("t1", "ok"));
    writer.enqueueMessage(assistantMessage("done"));

    expect(conversationFacts().length).toBe(afterUserTurn);
    expect(writer.pendingCount()).toBe(3);
  });

  it("is visible to the process writing it, so a continuing turn sees its own output", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("t1"));
    await writer.enqueueMessage(toolResultMessage("t1", "ok"));

    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user", "assistant", "toolResult"]);
  });

  it("commits as one batch that the branch shows exactly once", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("t1"));
    writer.enqueueMessage(toolResultMessage("t1", "ok"));
    writer.enqueueMessage(assistantMessage("done"));

    await writer.flushSavePoint();

    expect(conversationFacts().filter((type) => type === "chat.entries.appended").length).toBe(2);
    const branch = await readEntries(tree);
    expect(branch.map((entry) => (entry.kind === "message" ? entry.message.kind : entry.kind))).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
  });

  it("is dropped, not committed, when the writer suspends", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("half a thought"));

    writer.suspendPending();

    expect(writer.pendingCount()).toBe(0);
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user"]);
  });
});

describe("interrupted-turn recovery session isolation", () => {
  it("recovers a healthy conversation without selecting a later corrupt session's tool fact", async () => {
    await createConversationTreeWriter({ tree }).commitUserTurn(userMessage("hello"));
    const boundary = await ctx.storage.getInterruptionBoundary();
    const corrupt = ctx.store.append({
      aggregateId: "session:other",
      sessionId: "other",
      type: "tool.input.completed",
      version: 2,
      timestamp: Date.now(),
      actor: "flywheel",
      payload: { toolUseId: "theirs", providerCallId: "theirs", providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {} },
      payloadJson: "{{not-json",
    });
    expect(corrupt.position).toBeGreaterThan(boundary);
    const read = spyOn(ctx.store, "read");
    try {
      const resumed = await tryOpenConversationTree({ conversationId: ctx.conversationId, sessionId: ctx.sessionId, store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store) });
      if (!resumed) throw new Error(`expected conversation tree ${ctx.conversationId}`);
      await createConversationTreeWriter({ tree: resumed }).commitUserTurn(userMessage("carry on"));

      expect(read).toHaveBeenCalledWith({
        aggregateId: `session:${ctx.sessionId}`,
        types: ["tool.input.completed", "tool.result.recorded", "file.changed"],
        afterPosition: boundary,
      });
      expect((await resumed.buildContext()).messages.map((message) => message.content)).toEqual(["hello", "carry on"]);
      expect(ctx.store.readLatestPayloadByAggregateAndType("session:other", "tool.input.completed")).toBe("{{not-json");
    } finally {
      read.mockRestore();
    }
  });

  it("still rejects corrupt facts owned by the recovering session", async () => {
    ctx.store.append({
      aggregateId: `session:${ctx.sessionId}`,
      sessionId: ctx.sessionId,
      type: "tool.input.completed",
      version: 2,
      timestamp: Date.now(),
      actor: "flywheel",
      payload: { toolUseId: "mine", providerCallId: "mine", providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {} },
      payloadJson: "{{not-json",
    });

    await expect(tree.recordInterruptedTurn()).rejects.toThrow(CorruptEventRowError);
    expect(await tree.getBranch()).toHaveLength(0);
    expect(ctx.store.readLatestPayloadByAggregateAndType(`session:${ctx.sessionId}`, "tool.input.completed")).toBe("{{not-json");
  });
});
