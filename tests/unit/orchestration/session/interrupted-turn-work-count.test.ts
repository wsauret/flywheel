import { describe, expect, it } from "bun:test";
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface } from "../../../../src/infra/substrate/store/event-store-types";
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer";
import type { ConversationTreeProjectionState } from "../../../../src/orchestration/session/conversation/conversation-projection";
import type { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import { persistDanglingToolResults, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle";
import { turnEndOfEntry } from "../../../../src/orchestration/session/conversation/turn-end-record";
import { restoreRecordedReplies } from "../../../../src/orchestration/session/history/tool-exchange-recovery";
import { createToolExecutionProjection } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection";
import {
  assistantMessage,
  assistantToolUseMessage,
  createSavePointContext,
  disposeSavePointContext,
  toolResultMessage,
  userMessage,
  type SavePointTestContext,
} from "./_save-point-fixtures";
import { projectFolders } from "../../../helpers/directories.js";

// Owed recovery, a first send, and a first tool batch read the tail of the
// selected branch and the fold's evidence, never the history before the
// tail: a long history costs them the same entries as a short one.

interface Conversation {
  readonly ctx: SavePointTestContext;
  /** One reader for every handle, so that they share one held tree, whose
   *  entry index the counter watches. */
  readonly reader: AsyncEventStateReadSurface;
  readonly tree: ConversationTree;
}

async function inConversation<T>(run: (conversation: Conversation) => Promise<T>): Promise<T> {
  const ctx = await createSavePointContext();
  const reader = asAsyncEventReadSurface(ctx.store);
  const tree = await tryOpenConversationTree({ conversationId: ctx.conversationId, sessionId: ctx.sessionId, store: reader, writer: asAsyncEventWriter(ctx.store) });
  try {
    if (!tree) throw new Error("expected the conversation tree");
    return await run({ ctx, reader, tree });
  } finally {
    tree?.dispose();
    await disposeSavePointContext(ctx);
  }
}

/** Records the start of a tool execution that no outcome follows. */
function calledTool({ ctx }: Conversation, toolUseId: string): void {
  ctx.store.append({
    aggregateId: `session:${ctx.sessionId}`, sessionId: ctx.sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: 1,
    payload: {
      toolUseId, providerCallId: toolUseId, providerToolName: "search", toolName: "search", input: {}, inputBytes: 2, inputSha256: "input-sha", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, modelRequestId: "request-1",
    },
  });
}

async function append({ tree }: Conversation, messages: readonly ConversationMessage[]): Promise<void> {
  const committed = await tree.appendMessages(messages);
  if (committed.kind !== "committed") throw committed.cause;
}

/** Commits one early call whose reply landed while its execution recorded no
 *  outcome, then `turns` answered turns. Returns every committed entry id. */
async function seedHistory(conversation: Conversation, turns: number): Promise<ReadonlySet<string>> {
  calledTool(conversation, "early-call");
  const messages = [userMessage("start"), assistantToolUseMessage("early-call"), toolResultMessage("early-call", "found"), assistantMessage("done")];
  for (let turn = 0; turn < turns; turn += 1) messages.push(userMessage(`question ${turn}`), assistantMessage(`answer ${turn}`));
  await append(conversation, messages);
  return new Set((await conversation.tree.getBranch()).map((entry) => entry.id));
}

/** Watches the shared entry index from now on: each later revision of the
 *  fold carries the same index. The result counts the reads of the index,
 *  the entries of `history` among them, and the enumerations of the index. */
async function watchEntryReads({ tree }: Conversation, history: ReadonlySet<string>) {
  const state: { -readonly [Key in keyof ConversationTreeProjectionState]: ConversationTreeProjectionState[Key] } = await tree.getState();
  const read = new Set<string>();
  let reads = 0;
  let enumerations = 0;
  state.entriesById = new Proxy(state.entriesById, {
    get(target, key) {
      if (typeof key !== "string") return undefined;
      reads += 1;
      read.add(key);
      return target[key];
    },
    ownKeys(target) {
      enumerations += 1;
      return Reflect.ownKeys(target);
    },
  });
  return () => ({ reads, historyReads: [...history].filter((id) => read.has(id)).length, enumerations });
}

/** A dead owner's turn that a crash cut while its tool call ran, recovered
 *  as project recovery does. */
function recoverDirtyTail(turns: number) {
  return inConversation(async (conversation) => {
    const { ctx, reader, tree } = conversation;
    const history = await seedHistory(conversation, turns);
    calledTool(conversation, "cut-call");
    await append(conversation, [userMessage("fix the parser"), assistantToolUseMessage("cut-call")]);
    const counted = await watchEntryReads(conversation, history);
    const executions = await createToolExecutionProjection(reader, ctx.sessionId).replay();
    const protectedToolUseIds = new Set<string>();
    await restoreRecordedReplies({ store: reader, sessionId: ctx.sessionId, conversationId: ctx.conversationId, tree, executions, protectedToolUseIds, openReplyWaits: new Set() });
    await tree.recordInterruptedTurn({ ownerDead: true, protectedToolUseIds });
    const closedAgain = await persistDanglingToolResults(tree, protectedToolUseIds);
    return { ...counted(), protectedToolUseIds: [...protectedToolUseIds], closedAgain, tail: (await tree.getBranch()).slice(-2) };
  });
}

/** The first send of a chat with history, through the chat's writer, and
 *  its first tool batch, which a person's interrupt ends. */
function sendFirstToolTurn(turns: number) {
  return inConversation(async (conversation) => {
    const { ctx, reader, tree } = conversation;
    const history = await seedHistory(conversation, turns);
    const counted = await watchEntryReads(conversation, history);
    const writer = createConversationTreeWriterController({
      conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir), store: reader, projectionReader: reader, writer: asAsyncEventWriter(ctx.store),
    });
    try {
      await writer.commitUserTurn("fix the parser");
      writer.beginTurn();
      await writer.recordCanonicalMessage(assistantToolUseMessage("call-1"));
      await writer.recordCanonicalMessage(toolResultMessage("call-1", "done"));
      await writer.flushSavePoint();
      await writer.commitTurnEnd("person");
      await writer.endTurn();
    } finally {
      await writer.dispose();
    }
    return { ...counted(), tail: (await tree.getBranch()).slice(-4) };
  });
}

describe("recovery and the first turn read the tail, not the history", () => {
  it("recovering a dead owner's cut tool call reads the same entries after 20 and after 400 earlier turns", async () => {
    const short = await recoverDirtyTail(20);
    const long = await recoverDirtyTail(400);

    expect(short.reads).toBeGreaterThan(0);
    expect({ reads: long.reads, historyReads: long.historyReads }).toEqual({ reads: short.reads, historyReads: short.historyReads });
    expect(long.enumerations).toBe(0);
    // The early reply still protects its call from the repair sweep, and
    // the cut call closes once, in the record's batch.
    expect(long.protectedToolUseIds).toEqual(["early-call"]);
    expect(long.closedAgain).toBe(0);
    const [closed, record] = long.tail;
    expect(closed?.kind === "message" && closed.message.kind === "toolResult" && closed.message.toolUseId === "cut-call" && closed.message.interrupted).toBe(true);
    expect(record && turnEndOfEntry(record)).toEqual({ reason: "crash" });
  });

  it("a first send and its first tool batch read the same entries after 20 and after 400 earlier turns", async () => {
    const short = await sendFirstToolTurn(20);
    const long = await sendFirstToolTurn(400);

    expect(short.reads).toBeGreaterThan(0);
    expect({ reads: long.reads, historyReads: long.historyReads }).toEqual({ reads: short.reads, historyReads: short.historyReads });
    expect(long.enumerations).toBe(0);
    expect(long.tail.map((entry) => entry.kind === "message" ? entry.message.kind : entry.kind)).toEqual(["user", "assistant", "toolResult", "user"]);
    const record = long.tail.at(-1);
    expect(record && turnEndOfEntry(record)).toEqual({ reason: "paused", pausedBy: "person" });
  });
});
