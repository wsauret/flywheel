import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store";
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { buildSessionContext, validateBranchExtensionWork } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-context";
import { runToCompletion } from "../../../../src/infra/process/task-scheduling";
import type { ConversationEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types";
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage";
import { compaction, message, nextTimestamp, resetTimestamps } from "./_conversation-tree-entries";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

let baseDir: string;
let store: LocalSqliteEventStore;
const sessionId = "s_tree_context";
const conversationId = "c_tree_context";
function openStorage(): Promise<ConversationTreeStorage> {
  return ConversationTreeStorage.create({ conversationId, sessionId, now: nextTimestamp, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) });
}
async function openTree(): Promise<ConversationTree> {
  return new ConversationTree(await openStorage());
}

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-session-tree-ctx-"));
  resetTimestamps();
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
});

afterEach(() => {
  store.close();
  fs.rmSync(baseDir, { recursive: true, force: true });
});

describe("ConversationTree.appendMessage", () => {
  it("persists incomplete only when an assistant message is marked incomplete, and every label of a user entry", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "start" });
    const partialId = await tree.appendMessage({
      kind: "assistant",
      content: [{ type: "text", text: "partial" }],
      incomplete: true,
    });
    await tree.appendMessage({ kind: "user", content: "retry" });
    const completeId = await tree.appendMessage({ kind: "assistant", content: "done" });
    const nextId = await tree.appendMessage({ kind: "user", content: "next", origin: "system", replyRequired: true, runtimeNotice: true, framing: "claude" });

    const partial = await tree.getEntry(partialId);
    const complete = await tree.getEntry(completeId);
    const next = await tree.getEntry(nextId);
    if (partial?.kind !== "message" || complete?.kind !== "message" || next?.kind !== "message") throw new Error("expected message entries");
    expect(partial.message.kind).toBe("assistant");
    expect(complete.message.kind).toBe("assistant");
    if (partial.message.kind !== "assistant" || complete.message.kind !== "assistant") throw new Error("expected assistant messages");
    expect(partial.message.incomplete).toBe(true);
    expect(complete.message.incomplete).toBeUndefined();
    expect("incomplete" in next.message).toBe(false);
    expect(next.message).toMatchObject({ kind: "user", replyRequired: true, runtimeNotice: true, framing: "claude" });
    expect((await tree.buildContext()).messages.at(-1)).toMatchObject({ kind: "user", replyRequired: true, runtimeNotice: true, framing: "claude" });
  });

  it("keeps the turn-context label, and reads an unlabeled system entry of an earlier build unchanged", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "start", origin: "human" });
    // The shape that builds before 2026-11-20 wrote for every system-origin entry: no framing.
    await tree.appendMessage({ kind: "user", content: "Earlier guidance.", origin: "system" });
    await tree.appendMessage({ kind: "user", content: "Turn guidance.", origin: "system", framing: "turn-context" });
    expect((await tree.buildContext()).messages.slice(-2)).toEqual([
      { kind: "user", content: "Earlier guidance.", origin: "system" },
      { kind: "user", content: "Turn guidance.", origin: "system", framing: "turn-context" },
    ]);
  });

  it("round-trips complete assistant provider metadata", async () => {
    const tree = await openTree();
    await tree.appendMessage({
      kind: "assistant",
      content: "done",
      accessProvider: "openai_api",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-6-luna",
      timestamp: 1_787_206_337_949,
      stopReason: "tool_use",
      responseId: "resp_123",
      reasoningEffort: "high",
    });

    const context = await tree.buildContext({ allowAssistantTail: true });
    expect(context.messages).toEqual([{
      kind: "assistant",
      content: "done",
      accessProvider: "openai_api",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-6-luna",
      timestamp: 1_787_206_337_949,
      stopReason: "tool_use",
      responseId: "resp_123",
      reasoningEffort: "high",
    }]);
  });

  it("round-trips the blocked wait-state marker on toolResult messages", async () => {
    const tree = await openTree();
    await tree.appendMessage({
      kind: "assistant",
      content: [{ type: "tool_use", id: "toolu_h", name: "handoff", input: { summary: "draft" } }],
    });
    const resultId = await tree.appendMessage({
      kind: "toolResult",
      toolUseId: "toolu_h",
      content: [{ type: "text", text: "Your handoff passed validation but was NOT recorded." }],
      isError: true,
      blocked: true,
    });

    const persisted = await tree.getEntry(resultId);
    if (persisted?.kind !== "message" || persisted.message.kind !== "toolResult") throw new Error("expected toolResult entry");
    expect(persisted.message.blocked).toBe(true);
    expect(persisted.message.isError).toBe(true);

    const context = await tree.buildContext();
    const result = context.messages.find((m) => m.kind === "toolResult");
    if (result?.kind !== "toolResult") throw new Error("expected toolResult message");
    expect(result.blocked).toBe(true);
    expect(result.isError).toBe(true);
  });

  it("preserves raw tool ownership across display-only notices and rejects an unrelated result", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "inspect both" });
    await tree.appendMessage({
      kind: "assistant",
      content: [
        { type: "tool_use", id: "tool_a", name: "read", input: {} },
        { type: "tool_use", id: "tool_b", name: "read", input: {} },
      ],
    });
    const notice = await tree.appendMessage({ kind: "system", content: "returned words", displayOnly: true });
    expect(await tree.getEntry(notice)).toMatchObject({ displayOnly: true, message: { content: "returned words" } });
    await tree.appendMessage({ kind: "toolResult", toolUseId: "tool_a", content: [{ type: "text", text: "first" }] });
    // A display-only notice can land while the exchange is open, such as a
    // subagent's returned input; the result after it still answers its call.
    const context = await tree.buildContext({ allowAssistantTail: true });
    expect(context.messages.map((item) => item.kind)).toEqual(["user", "assistant", "toolResult"]);
    expect(JSON.stringify(context)).not.toContain("returned words");

    await expect(tree.appendMessage({
      kind: "toolResult",
      toolUseId: "tool_other",
      content: [{ type: "text", text: "wrong owner" }],
    })).rejects.toThrow(/tool_other.*tool_use/i);
  });

  it("rejects a later mismatched or duplicate result in one append batch", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "inspect both" });
    const cases = [
      ["tool_other", "wrong owner"],
      ["tool_a", "duplicate result"],
    ] as const;

    for (const [toolUseId, text] of cases) {
      const outcome = await tree.appendMessages([
        {
          kind: "assistant",
          content: [
            { type: "tool_use", id: "tool_a", name: "read", input: {} },
            { type: "tool_use", id: "tool_b", name: "read", input: {} },
          ],
        },
        {
          kind: "toolResult",
          toolUseId: "tool_a",
          content: [{ type: "text", text: "first" }],
        },
        {
          kind: "toolResult",
          toolUseId,
          content: [{ type: "text", text }],
        },
      ]);

      expect(outcome.kind).toBe("notCommitted");
      expect((await tree.getBranch()).map((entry) => entry.kind === "message" ? entry.message.kind : entry.kind)).toEqual(["user"]);
    }
  });
});

describe("buildSessionContext", () => {
  it("buildContext preserves compacted context when walking from the source boundary", async () => {
    const storage = await openStorage();
    const tree = new ConversationTree(storage);
    const old = message(null, "11111111", "user", "old dropped");
    const call: ConversationEntry = {
      kind: "message", id: "22222222", parentId: "11111111", timestamp: nextTimestamp(),
      message: { kind: "assistant", content: [{ type: "tool_use", id: "tool_a", name: "search", input: {} }] },
    };
    const source: ConversationEntry = {
      kind: "message", id: "33333333", parentId: "22222222", timestamp: nextTimestamp(),
      message: { kind: "toolResult", toolUseId: "tool_a", content: [{ type: "text", text: "model.turn.completed" }] },
    };
    const suffixOne = message("33333333", "44444444", "user", "source suffix one");
    const suffixTwo = message("44444444", "55555555", "user", "source suffix two");
    const compacted = compaction("55555555", "66666666", "33333333");
    const afterOne = message("66666666", "77777777", "user", "after compaction one");
    const afterTwo = message("77777777", "88888888", "user", "after compaction two");
    const fullBranch = [old, call, source, suffixOne, suffixTwo, compacted, afterOne, afterTwo];

    await storage.appendEntries(fullBranch);
    expect((await storage.getContextPathToRoot("88888888")).map((entry) => entry.id)).toEqual(["33333333", "44444444", "55555555", "66666666", "77777777", "88888888"]);
    const expected = ["source suffix one", "source suffix two", "after compaction one", "after compaction two"];
    expect((await tree.buildContext()).messages.map((m) => m.content)).toEqual(expected);
    expect(buildSessionContext(fullBranch).messages.map((m) => m.content)).toEqual(expected);
    await tree.dispose();
  });

  it("omits the source suffix when sourceLeafId is the compaction parent", () => {
    const source = message(null, "11111111", "user", "source summarized");
    const compacted = compaction("11111111", "22222222", "11111111");
    const after = message("22222222", "33333333", "user", "after compaction");

    const ctx = buildSessionContext([source, compacted, after]);
    expect(ctx.messages.map((m) => (typeof m.content === "string" ? m.content : ""))).toEqual(["after compaction"]);
  });

});

describe("unreadable history gaps", () => {
  it("gives each unreadable entry of a batch one gap that holds only that entry", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "start" });
    const k = 16;
    const padding = "x".repeat(1000);
    const newer = Array.from({ length: k }, (_, index) => ({ kind: "future", id: `newer${index}`, parentId: null, padding }));
    const unknownKinds = [{ kind: "future", id: "v1a", parentId: null }, { kind: "future", id: "v1b", parentId: "v1a" }];
    for (const [version, entries] of [[9, newer], [3, unknownKinds]] as const) {
      store.append({
        aggregateId: `conversation:${conversationId}`, sessionId, type: "chat.entries.appended",
        version, actor: "flywheel", timestamp: Date.now(), payload: { conversationId, entries },
      });
    }

    const gaps = (await tree.buildContext()).messages.slice(1).map((entry) => String(entry.content));
    expect(gaps).toHaveLength(k + unknownKinds.length);
    for (const [index, entry] of [...newer, ...unknownKinds].entries()) {
      expect(gaps[index]).toMatch(new RegExp(`^<conversationHistoryGap provenance="degraded" position="\\d+" version="${index < k ? 9 : 3}" type="chat.entries.appended" entry="${entry.id}">`));
      expect(gaps[index]).toEndWith(`>${JSON.stringify(entry)}</conversationHistoryGap>`);
    }
    // Linear in the batch: the k gaps together cost about one copy of the batch, not k copies.
    expect(gaps.slice(0, k).join("").length).toBeLessThan(2 * JSON.stringify(newer).length);
  });
});

describe("unreadable tool results", () => {
  it("an unreadable result inside an exchange reads as a result that could not be read, with its gap after the exchange", async () => {
    const tree = await openTree();
    await tree.appendMessage({ kind: "user", content: "read it" });
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "u1", name: "read", input: {} }] });
    const callId = await tree.getLeafId();
    // A result row that this release cannot decode, then a readable reply chained after it.
    store.append({
      aggregateId: `conversation:${conversationId}`, sessionId, type: "chat.entries.appended",
      version: 9, actor: "flywheel", timestamp: Date.now(), payload: { conversationId, entries: [{ kind: "future", id: "lost", parentId: callId }] },
    });
    await tree.appendMessage({ kind: "user", content: "and then?" });

    const messages = (await tree.buildContext()).messages;
    expect(messages.map((item) => item.kind)).toEqual(["user", "assistant", "toolResult", "user", "user"]);
    expect(messages[2]).toMatchObject({ toolUseId: "u1", isError: true, content: [{ type: "text", text: "The result of tool 'read' could not be read from the stored history." }] });
    expect(String(messages[3]?.content)).toStartWith("<conversationHistoryGap");
  });
});

describe("write gate", () => {
  it("reads only the branch's last exchange, however long the history", () => {
    const history: ConversationEntry[] = Array.from({ length: 5_000 }, (_, index) => message(index === 0 ? null : `m${index - 1}`, `m${index}`, index % 2 === 0 ? "user" : "assistant", `turn ${index}`));
    let pulled = 0;
    function* newestFirst(): Generator<ConversationEntry> {
      for (let index = history.length - 1; index >= 0; index -= 1) {
        pulled += 1;
        yield history[index]!;
      }
    }
    runToCompletion(validateBranchExtensionWork(newestFirst(), [message("m4999", "next", "user", "go on")]));
    expect(pulled).toBe(1);
  });
});

describe("ConversationTree.moveTo and branch summary", () => {
  it("drops the branch summary on rewind and keeps the abandoned branch readable after reopen and append", async () => {
    const tree = await openTree();
    const root = await tree.appendMessage({ kind: "user", content: "first" });
    const answer = await tree.appendMessage({ kind: "assistant", content: "second" });
    const abandoned = await tree.appendMessage({ kind: "user", content: "third" });
    await tree.moveTo(root, { summary: "lessons from the first answer" });
    await tree.appendMessage({ kind: "user", content: "follow-up" });
    expect((await tree.buildContext()).messages).toEqual([
      { kind: "user", content: "first" },
      { kind: "user", origin: "system", content: `<branchSummary fromId="${root}">lessons from the first answer</branchSummary>` },
      { kind: "user", content: "follow-up" },
    ]);
    await tree.moveTo(root);
    expect(await tree.getLeafId()).toBe(root);
    expect((await tree.buildContext()).messages).toEqual([{ kind: "user", content: "first" }]);
    await tree.dispose();

    const reopened = new ConversationTree(await ConversationTreeStorage.open({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) }));
    try {
      expect(await reopened.getLeafId()).toBe(root);
      expect((await reopened.buildContext()).messages.map((m) => m.content)).toEqual(["first"]);
      await reopened.appendMessage({ kind: "user", content: "alt-branch" });
      expect((await reopened.buildContext()).messages.map((m) => m.content)).toEqual(["first", "alt-branch"]);
      expect((await reopened.getBranch(abandoned)).map((entry) => entry.id)).toEqual([root, answer, abandoned]);
      expect(await reopened.getEntry(answer)).toMatchObject({ message: { content: "second" } });
    } finally {
      await reopened.dispose();
    }
  });

});

describe("context cache", () => {
  it("pins ordinary, degraded, and pending history across cooperative yields", async () => {
    const storage = await openStorage();
    await storage.appendEntries([message(null, "capture1", "user", "captured")]);
    const appendGap = () => store.append({
      aggregateId: `conversation:${conversationId}`, sessionId, type: "chat.entries.appended",
      version: 999, actor: "flywheel", timestamp: Date.now(), payload: { unreadable: true },
    });
    appendGap();
    const state = await storage.getState();
    const gap = state.degraded.materialize()[0];
    if (!gap) throw new Error("expected captured degraded record");
    storage.appendPending(message("capture1", "pending1", "user", "held before"));
    let clock = 0;
    let yielded = false;
    const tree = new ConversationTree(storage, {
      now: () => {
        clock += 8;
        return clock;
      },
      yieldToNextTask: async () => {
        if (yielded) return;
        yielded = true;
        // This gap is anchored to the captured old leaf, not the new suffix.
        appendGap();
        await storage.getState();
        await storage.appendEntries([message("capture1", "capture2", "user", "later")]);
        storage.appendPending(message("capture2", "pending2", "user", "held later"));
      },
    });
    const captured = await tree.buildContext();
    expect(yielded).toBe(true);
    // A fact with no entries array has no single entry to stand for: its gap holds the whole stored fact.
    expect(gap.raw).toMatchObject({ type: "chat.entries.appended", version: 999, payload: { unreadable: true }, position: gap.event.position });
    expect(captured.messages.map((entry) => entry.content)).toEqual([
      "captured", `<conversationHistoryGap provenance="degraded" position="${gap.event.position}" version="999" type="chat.entries.appended">${JSON.stringify(gap.raw)}</conversationHistoryGap>`, "held before",
    ]);
    const later = await tree.buildContext();
    expect(later).not.toBe(captured);
    expect(later.messages.map((entry) => entry.content)).toEqual([
      "captured", expect.stringContaining('provenance="degraded"'), expect.stringContaining('provenance="degraded"'),
      "later", "held later",
    ]);
    expect(await tree.buildContext()).toBe(later);
  });

  it("reuses a cached active-branch context until a mutation invalidates it", async () => {
    const tree = await openTree();
    expect((await tree.buildContext()).messages).toEqual([]);
    await tree.appendMessage({ kind: "user", content: "alpha" });
    const first = await tree.buildContext();
    expect(first.messages).toEqual([{ kind: "user", content: "alpha" }]);
    const cached = await tree.buildContext();
    expect(cached).toBe(first);

    await tree.appendMessage({ kind: "user", content: "beta" });
    const after = await tree.buildContext();
    expect(after).not.toBe(first);
    expect(after.messages.length).toBe(first.messages.length + 1);
    store.append({
      aggregateId: `conversation:${conversationId}`, sessionId, type: "chat.entries.appended",
      version: 999, actor: "flywheel", timestamp: Date.now(), payload: { unreadable: true },
    });
    const recovered = await tree.buildContext();
    expect(recovered).not.toBe(after);
    expect(recovered.messages.at(-1)?.content).toContain('provenance="degraded"');
  });

});

describe("large tree reconstruction", () => {
  it("opens and walks a large tree without repeated full-file scans", async () => {
    const storage = await openStorage();
    const batch: ConversationEntry[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 500; i += 1) {
      const id = `entry${String(i).padStart(4, "0")}`;
      batch.push({
        kind: "message",
        id,
        parentId: parent,
        timestamp: nextTimestamp(),
        message: { kind: "user", content: `m-${i}` },
      });
      parent = id;
    }
    await storage.appendEntries(batch);
    const reopened = new ConversationTree(await ConversationTreeStorage.open({ conversationId, sessionId, store: asAsyncEventReadSurface(store) }));
    const branch = await reopened.getBranch();
    expect(branch.length).toBe(500);
    const cached = await reopened.buildContext();
    expect(await reopened.buildContext()).toBe(cached);
  });
});

describe("buildSessionContext — missing compaction source", () => {
  it("throws when the compaction's sourceLeafId is missing from the branch", () => {
    const m1 = message(null, "11111111", "user", "kept-but-spliced-out");
    expect(() => buildSessionContext([m1, compaction("11111111", "22222222", "99999999")])).toThrow(/not in the active branch/i);
  });
});
