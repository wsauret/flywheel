import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createConversationTreeWriter } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-writer";
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer";
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types";
import {
  assistantMessage,
  assistantToolUseMessage,
  createSavePointContext,
  disposeSavePointContext,
  messageContent,
  readEntries,
  toolResultMessage,
  toolResultMessages,
  userMessage,
  type SavePointTestContext,
} from "./_save-point-fixtures";
import { projectFolders } from "../../../helpers/directories.js";

let ctx: SavePointTestContext;
let tree: ConversationTree;

beforeEach(async () => {
  ctx = await createSavePointContext();
  tree = ctx.tree;
});

afterEach(() => disposeSavePointContext(ctx));

describe("raw live conversation capture", () => {
  it("yields cooperatively while keeping one captured pending boundary", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("main question"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("running"));
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let clock = 0;
    let paused = false;
    const capturedTree = new ConversationTree(ctx.storage, {
      now: () => { clock += 8; return clock; },
      yieldToNextTask: async () => {
        if (paused) return;
        paused = true;
        reached.resolve();
        await resume.promise;
      },
    });
    const capture = capturedTree.captureLiveContext();
    await reached.promise;
    await writer.enqueueMessage(toolResultMessage("running", "finished after capture"));
    resume.resolve();
    expect((await capture).messages).toEqual([userMessage("main question"), assistantToolUseMessage("running")]);
    expect((await tree.captureLiveContext()).messages).toHaveLength(3);
    expect(writer.pendingCount()).toBe(2);
  });

  it("copies committed and held history without repairing open tools or flushing the source", async () => {
    const writer = createConversationTreeWriter({ tree });
    const user = userMessage("main question");
    const calls = assistantToolUseMessage("finished", "running");
    const result = toolResultMessage("finished", "available result");
    await writer.commitUserTurn(user);
    writer.beginTurn();
    await writer.enqueueMessage(calls);
    await writer.flushSavePoint(new Set(["finished", "running"]));
    await writer.enqueueMessage(result);
    const before = await readEntries(tree);
    const { messages: snapshot, committed } = await writer.captureLiveContext();
    expect(snapshot).toEqual([user, calls, result]);
    // The held result is no part of what the conversation's leaf rebuilds to.
    expect(committed).toMatchObject({ leafEntryId: await tree.getLeafId(), count: 2 });
    expect(await tree.captureCommittedForkMessages()).toEqual([user]);
    expect(await readEntries(tree)).toEqual(before);
    expect(writer.pendingCount()).toBe(1);
    await writer.enqueueMessage(toolResultMessage("running", "later result"));
    expect(snapshot).toEqual([user, calls, result]);
    expect((await tree.captureLiveContext()).messages).toHaveLength(4);
    const capturedCalls = snapshot[1];
    if (capturedCalls?.kind !== "assistant" || typeof capturedCalls.content === "string") throw new Error("expected captured calls");
    const capturedCall = capturedCalls.content[0];
    if (capturedCall?.type !== "tool_use") throw new Error("expected a captured tool call");
    capturedCall.input = { changed: true };
    expect(((await tree.captureLiveContext()).messages)[1]).toEqual(calls);
  });

  it("captures pending user and assistant history through the chat dependency port after compaction", async () => {
    const controller = createConversationTreeWriterController({
      conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
      store: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store),
      writer: asAsyncEventWriter(ctx.store),
    });
    await controller.commitUserTurn("old question");
    await controller.recordCanonicalMessage(assistantMessage("old answer"));
    await controller.recordCompaction({
      tokensBefore: 100, measureTokensAfter: () => 1, additions: [userMessage("compacted context")], after: "park",
    });
    controller.beginTurn();
    await controller.recordCanonicalMessage(userMessage("held question"));
    await controller.recordCanonicalMessage(assistantMessage("held answer"));
    const snapshot = (await controller.captureLiveContext()).messages;
    expect(snapshot).toEqual([userMessage("compacted context"), userMessage("held question"), assistantMessage("held answer")]);
    expect(await controller.captureCommittedForkMessages()).toEqual([userMessage("compacted context")]);
    await controller.dispose();
  });
});

describe("ConversationTreeWriterController — commit ids", () => {
  it("returns a durable entry id while idle and null for in-turn buffered commits", async () => {
    const controller = createConversationTreeWriterController({
      conversationId: ctx.conversationId,
      sessionId: ctx.sessionId,
      ...projectFolders(ctx.baseDir),
      store: asAsyncEventReadSurface(ctx.store),
      projectionReader: asAsyncEventReadSurface(ctx.store),
      writer: asAsyncEventWriter(ctx.store),
    });
    try {
      const entryId = await controller.commitUserTurn("idle");
      const branch = await readEntries(tree);
      expect(entryId).toBe(branch[0]!.id);
      controller.beginTurn();
      await expect(controller.commitUserTurn("buffered")).resolves.toBeNull();
      expect(await readEntries(tree)).toHaveLength(1);
      await controller.flushSavePoint();
      const flushed = await readEntries(tree);
      expect(flushed).toHaveLength(2);
      expect(messageContent(flushed[1])?.content).toBe("buffered");
    } finally {
      await controller.dispose();
    }
  });
});

describe("ConversationTreeWriter — save-point flush ordering", () => {
  it("flushes pending entries in request order and preserves parent links", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("tool-1"));
    writer.enqueueMessage(toolResultMessage("tool-1", "model.turn.completed"));
    writer.enqueueMessage(assistantMessage("final answer"));

    await writer.flushSavePoint();

    const branch = await readEntries(tree);
    expect(branch.length).toBe(4);
    expect(messageContent(branch[0])?.kind).toBe("user");
    expect(messageContent(branch[1])?.kind).toBe("assistant");
    expect(messageContent(branch[2])?.kind).toBe("toolResult");
    expect(messageContent(branch[3])?.kind).toBe("assistant");
    // parent chain
    expect(branch[1]?.parentId).toBe(branch[0]?.id ?? null);
    expect(branch[2]?.parentId).toBe(branch[1]?.id ?? null);
    expect(branch[3]?.parentId).toBe(branch[2]?.id ?? null);
  });
});

describe("ConversationTreeWriter — deferred tool save points", () => {
  it("commits a deferred tool call before execution and appends its result later", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("choose"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("ask-1"));

    await writer.flushSavePoint(new Set(["ask-1"]));

    expect((await readEntries(tree)).map((entry) => messageContent(entry)?.kind)).toEqual(["user", "assistant"]);

    writer.enqueueMessage(toolResultMessage("ask-1", "User answered: beta"));
    writer.enqueueMessage(assistantMessage("done"));
    await writer.flushSavePoint();

    expect((await tree.buildContext({ allowAssistantTail: true })).messages.map((message) => message.kind)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });
});

describe("ConversationTreeWriter — flush race", () => {
  it("drains a save point synchronously; later enqueues wait for the next save point", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("answer"));
    const flush = writer.flushSavePoint();
    // The SQLite tree append is synchronous, so this enqueue is after the
    // save-point drain and belongs to the next batch.
    writer.enqueueMessage(userMessage("queued during flush"));
    await flush;
    expect(writer.pendingCount()).toBe(1);
    await writer.flushSavePoint();
    const branch = await readEntries(tree);
    expect(branch.length).toBe(3);
    expect(messageContent(branch[2])?.content).toBe("queued during flush");
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user", "assistant", "user"]);
  });

  // A later delivery of the same notification looks for its key, and a
  // second read of one must not fail the turn's save point.
  it("names a background notification's entry by its key, and never fails a save point on a notification the tree already holds", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    const notification: ConversationMessage = { kind: "user", content: "exited with code 0", origin: "system", backgroundNotificationIds: ["command:bash-bg-1"], replyRequired: true };
    writer.enqueueMessage(assistantMessage("waiting"));
    writer.enqueueMessage(notification);
    await writer.flushSavePoint();
    expect(messageContent(await tree.getEntry("command:bash-bg-1"))).toMatchObject({ content: "exited with code 0" });

    writer.enqueueMessage(notification);
    await writer.flushSavePoint();

    expect((await readEntries(tree)).length).toBe(4);
  });

  it("back-to-back save-point flushes do not duplicate appends or lose later messages", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("answer"));
    const first = writer.flushSavePoint();
    const second = writer.flushSavePoint();
    writer.enqueueMessage(userMessage("raced"));
    await Promise.all([first, second]);
    await writer.flushSavePoint();
    const branch = await readEntries(tree);
    expect(branch.length).toBe(3);
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user", "assistant", "user"]);
  });

});

describe("ConversationTree — projection gate", () => {
  it("refuses a batch that would project adjacent complete assistant messages", async () => {
    await tree.appendMessage(userMessage("hi"));
    expect((await tree.appendMessages([assistantMessage("first")])).kind).toBe("committed");
    const outcome = await tree.appendMessages([assistantMessage("second")]);
    expect(outcome.kind).toBe("notCommitted");
    expect((await readEntries(tree)).length).toBe(2);
  });

  it("preserves incomplete assistant before continuation", async () => {
    await tree.appendMessage(userMessage("hi"));
    await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: "cut off" }], incomplete: true });
    const outcome = await tree.appendMessages([assistantMessage("retried answer")]);
    expect(outcome.kind).toBe("committed");
    await tree.appendMessage(userMessage("next"));
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual([
      "user", "assistant", "assistant", "user",
    ]);
  });

  it("refuses a duplicate result, an orphan result, and a user entry inside an open exchange", async () => {
    await tree.appendMessage(userMessage("run"));
    await tree.appendMessages([assistantToolUseMessage("t1"), toolResultMessage("t1", "ok")]);

    expect((await tree.appendMessages([toolResultMessage("t1", "again")])).kind).toBe("notCommitted");
    expect((await tree.appendMessages([toolResultMessage("stray", "orphan")])).kind).toBe("notCommitted");

    await tree.appendMessages([assistantToolUseMessage("t2")]);
    expect((await tree.appendMessages([userMessage("too early")])).kind).toBe("notCommitted");
    expect((await readEntries(tree)).map((entry) => messageContent(entry)?.kind)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  it("accepts a result run that completes its exchange over two commits", async () => {
    await tree.appendMessage(userMessage("run"));
    expect((await tree.appendMessages([assistantToolUseMessage("t1", "t2"), toolResultMessage("t1", "one")])).kind).toBe("committed");
    expect((await tree.appendMessages([toolResultMessage("t2", "two")])).kind).toBe("committed");
    expect((await tree.appendMessages([assistantMessage("done")])).kind).toBe("committed");
    expect((await tree.buildContext({ allowAssistantTail: true })).messages.map((message) => message.kind)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
  });

  it("a blocked batch stays pending in the writer and never lands on disk", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("hi"));
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("first"));
    await writer.flushSavePoint();
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("second"));
    await expect(writer.flushSavePoint()).rejects.toThrow(/would follow another complete assistant message/);
    expect(writer.pendingCount()).toBe(1);
    expect((await readEntries(tree)).length).toBe(2);
  });
});

describe("ConversationTreeWriter — turn-boundary behavior", () => {
  it("closes dangling tool_use blocks with not-run results before a queued follow-up", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("first"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("test_call", "lint_call"));
    await writer.commitUserTurn(userMessage("follow-up"));

    // The follow-up waits behind the calls while the turn can still answer them.
    await writer.flushSavePoint();
    expect((await readEntries(tree)).map((entry) => messageContent(entry)?.kind)).toEqual(["user", "assistant"]);

    await writer.endTurn();
    const branch = await readEntries(tree);
    expect(branch.map((entry) => messageContent(entry)?.kind)).toEqual(["user", "assistant", "toolResult", "toolResult", "user"]);
    expect([branch[2], branch[3]].map(messageContent)).toEqual([
      { kind: "toolResult", toolUseId: "test_call", isError: true, content: [{ type: "text", text: "Tool 'search' did not run: the turn stopped before the call ran." }] },
      { kind: "toolResult", toolUseId: "lint_call", isError: true, content: [{ type: "text", text: "Tool 'search' did not run: the turn stopped before the call ran." }] },
    ]);
    expect(messageContent(branch[4])?.content).toBe("follow-up");
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user", "assistant", "toolResult", "toolResult", "user"]);
  });

  it("preserves complete tool results without synthetic entries", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("first"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("test_call", "lint_call"));
    for (const result of toolResultMessages([
      ["test_call", "tests passed"],
      ["lint_call", "lint passed"],
    ])) {
      writer.enqueueMessage(result);
    }

    await writer.flushSavePoint();

    const branch = await readEntries(tree);
    expect(branch.length).toBe(4);
    expect(messageContent(branch[1])?.kind).toBe("assistant");
    const results = [branch[2], branch[3]].map((entry) => {
      const persisted = messageContent(entry);
      if (persisted?.kind !== "toolResult") throw new Error("expected toolResult message");
      return persisted;
    });
    expect(results.map((message) => message.toolUseId)).toEqual(["test_call", "lint_call"]);
    expect(results.some((message) => message.interrupted === true)).toBe(false);
    expect(results.map((message) => message.content)).toEqual([
      [{ type: "text", text: "tests passed" }],
      [{ type: "text", text: "lint passed" }],
    ]);
    expect((await tree.buildContext()).messages.map((message) => message.kind)).toEqual(["user", "assistant", "toolResult", "toolResult"]);
  });
});

describe("ConversationTreeWriter — dispose and error surfacing", () => {
  it("keeps the turn in memory when the canonical save point fails, writing no retry marker", async () => {
    let appendCalls = 0;
    const realAppendMessages = tree.appendMessages.bind(tree);
    const append = spyOn(tree, "appendMessages").mockImplementation(async (...args) => {
      appendCalls += 1;
      return appendCalls === 1
        ? realAppendMessages(...args)
        : { kind: "notCommitted", cause: new Error("save point failed") } as const;
    });
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("start"));
    writer.beginTurn();
    writer.enqueueMessage({ kind: "assistant", content: [{ type: "text", text: "partial" }], incomplete: true });

    await expect(writer.flushSavePoint()).rejects.toThrow();

    // The failed save point remains pending for the next flush and is visible
    // to this process's provider context without becoming durable.
    expect(writer.pendingCount()).toBe(1);
    expect((await tree.buildContext({ allowAssistantTail: true })).messages.map((message) => message.kind)).toEqual(["user", "assistant"]);
    expect((await readEntries(tree)).map((entry) => messageContent(entry)?.kind)).toEqual(["user"]);
    const facts = ctx.store.read({ aggregateId: `conversation:${ctx.conversationId}` });
    expect(JSON.stringify(facts)).not.toMatch(/retryMarker|resumed|dedup/i);
    append.mockRestore();

    // The failed drain does not stop the drains after it.
    await writer.flushSavePoint();
    expect(writer.pendingCount()).toBe(0);
    expect((await readEntries(tree)).map((entry) => messageContent(entry)?.kind)).toEqual(["user", "assistant"]);
  });

  it("a failed authoritative flush rejects so the caller can mark the session failed", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("hi"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantMessage("queued"));
    // Force a failure by disposing the underlying storage, then flushing.
    await tree.dispose();
    await expect(writer.flushSavePoint()).rejects.toThrow();
  });
});

describe("ConversationTreeWriter — the turn owner declares the phase", () => {
  const systemNotice = (content: string): ConversationMessage => ({ kind: "system", content });
  const branchKinds = async (): Promise<string[]> =>
    (await readEntries(tree)).map((entry) => (entry.kind === "message" ? entry.message.kind : entry.kind));

  function trackedWriter() {
    let recoveries = 0;
    const writer = createConversationTreeWriter({
      tree,
      recoverFinalizedToolResults: async () => { recoveries += 1; },
    });
    return { writer, recoveries: () => recoveries };
  }

  it("stays in-turn after a save point empties the buffer, so a notice queues and runs no recovery", async () => {
    const { writer, recoveries } = trackedWriter();
    await writer.commitUserTurn(userMessage("run the tools"));
    expect(recoveries()).toBe(1);
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("t1"));
    // The assistant barrier: the tool call commits before its tool finishes.
    await writer.flushSavePoint(new Set(["t1"]));
    expect(writer.pendingCount()).toBe(0);

    // A learning-review notice lands while the tool still runs.
    await expect(writer.commitUserTurn(systemNotice("Updated skill"))).resolves.toBeNull();
    expect(recoveries()).toBe(1);
    expect(await branchKinds()).toEqual(["user", "assistant"]);

    writer.enqueueMessage(toolResultMessage("t1", "ok"));
    await writer.flushSavePoint();
    expect(await branchKinds()).toEqual(["user", "assistant", "toolResult", "system"]);

    writer.enqueueMessage(assistantMessage("done"));
    await writer.endTurn();
    const next = await writer.commitUserTurn(userMessage("next"));
    expect(next).not.toBeNull();
    expect(recoveries()).toBe(2);
    expect(await branchKinds()).toEqual(["user", "assistant", "toolResult", "system", "assistant", "user"]);
  });

  it("holds a notice that arrives before the barrier until the exchange closes", async () => {
    const { writer } = trackedWriter();
    await writer.commitUserTurn(userMessage("run the tools"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("t1"));
    await expect(writer.commitUserTurn(systemNotice("Updated skill"))).resolves.toBeNull();

    await writer.flushSavePoint(new Set(["t1"]));
    expect(await branchKinds()).toEqual(["user", "assistant"]);

    writer.enqueueMessage(toolResultMessage("t1", "ok"));
    await writer.flushSavePoint();
    expect(await branchKinds()).toEqual(["user", "assistant", "toolResult", "system"]);
  });

  it("releases a held notice at the turn's end even when a call never got its result", async () => {
    const { writer } = trackedWriter();
    await writer.commitUserTurn(userMessage("run the tools"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("t1"));
    await writer.flushSavePoint(new Set(["t1"]));
    await expect(writer.commitUserTurn(systemNotice("Interrupted by user."))).resolves.toBeNull();

    await writer.endTurn();
    // The notice closes the exchange, so the call it never ran gets its not-run result first.
    expect(await branchKinds()).toEqual(["user", "assistant", "toolResult", "system"]);
    expect(messageContent((await readEntries(tree))[2])).toMatchObject({ toolUseId: "t1", isError: true });
    await expect(writer.commitUserTurn(userMessage("carry on"))).resolves.not.toBeNull();
  });

  it("keeps a held notice when the turn's own output is suspended", async () => {
    const { writer } = trackedWriter();
    await writer.commitUserTurn(userMessage("ask"));
    writer.beginTurn();
    writer.enqueueMessage(assistantMessage("half a thought"));
    await expect(writer.commitUserTurn(systemNotice("Interrupted by user."))).resolves.toBeNull();

    writer.suspendPending();
    expect(writer.pendingCount()).toBe(0);
    await writer.flushSavePoint();
    expect(await branchKinds()).toEqual(["user", "system"]);
  });
});
