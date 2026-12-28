import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types";
import { createConversationTreeWriter } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-writer";
import { createConversationTree, tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle";
import type { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import { recoverFinalizedToolResultCheckpoints } from "../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint";
import { buildMutationEvidence, buildMutationFileEvidence } from "../../../../src/infra/substrate/file-mutations/mutation-evidence";
import { hydrateToolContentFact } from "../../../../src/infra/substrate/store/tool-content-hydration";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { planStoredImage } from "../../../../src/infra/substrate/stored-images";
import { planSessionContent } from "../../../../src/infra/substrate/session-content";
import {
  assistantToolUseMessage,
  createSavePointContext,
  disposeSavePointContext,
  userMessage,
  toolResultMessage,
  type SavePointTestContext,
} from "./_save-point-fixtures";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";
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

async function attachingProcess(): Promise<ConversationTree> {
  const fresh = await tryOpenConversationTree({
    conversationId: ctx.conversationId,
    sessionId: ctx.sessionId,
    store: asAsyncEventReadSurface(ctx.store),
    writer: asAsyncEventWriter(ctx.store),
  });
  if (!fresh) throw new Error(`expected conversation tree ${ctx.conversationId}`);
  return fresh;
}

describe("finalized tool result checkpoint recovery", () => {
  it("recovers only the completed subset of private changes in call order once, including a budgeted image result", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("go"));
    writer.beginTurn();
    const ids = ["first", "missing", "damaged-text", "damaged-image", "last"];
    await writer.enqueueMessage(assistantToolUseMessage(...ids));
    await writer.flushSavePoint(new Set(ids));
    const image = planStoredImage({ type: "image", mediaType: "image/png", data: "eA==" });
    ctx.store.stageSessionContentNodes(ctx.sessionId, image.nodes);
    for (const id of ["last", "first", "stale", "damaged-text", "damaged-image"]) {
      const withImage = id === "last" || id === "damaged-image";
      const { reference, nodes } = planSessionContent(JSON.stringify([["key", id], [id, "1"]]));
      ctx.store.stageSessionContentNodes(ctx.sessionId, nodes);
      ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:${id}`, {
        version: withImage ? 3 : 2, conversationId: ctx.conversationId, toolUseId: id, toolName: "search",
        budgetExempt: false, turnBudgetChars: 16000, registrationOrdinal: id === "stale" ? ids.length : ids.indexOf(id),
        content: [{ type: "text", text: "v".repeat(18000) }, ...withImage ? [image.stored] : []], outcome: "ok",
        toolState: { type: "tool_state_reference", owner: "search", content: reference },
      });
      if (id.startsWith("damaged-")) {
        const db = new Database(resolveEventStoreDbFile(projectStateDir(ctx.baseDir)));
        try {
          const damage = withImage ? "content = '{}'" : "session_content_node = 0";
          expect(db.query(`UPDATE tool_content SET ${damage} WHERE session_id = ? AND sha256 = ?`).run(ctx.sessionId, reference.root).changes).toBe(1);
        } finally { db.close(); }
      }
    }
    const held = () => ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result");
    const damaged = held().filter(row => row.key.includes(":damaged-"));
    expect(damaged).toHaveLength(2);
    const resumed = await attachingProcess();
    try {
      const recover = () => recoverFinalizedToolResultCheckpoints({
        conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
        store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store), tree: resumed,
      });
      const messages = await recover();
      expect(messages).toHaveLength(2);
      expect(JSON.stringify(messages)).toContain("<persisted-output>");
      expect(await recover()).toEqual([]);
      const state = await resumed.getState();
      expect(Object.fromEntries(await state.toolState.snapshot(state.leafId, "search"))).toEqual({ key: "last", first: "1", last: "1" });
      const idle = createConversationTreeWriter({ tree: resumed, recoverFinalizedToolResults: async () => { await recover(); } });
      await idle.commitUserTurn(userMessage("continue"));
      expect((await resumed.getBranch()).at(-1)).toMatchObject({ message: { kind: "user", content: "continue" } });
      expect(held()).toEqual(damaged);
    } finally {
      resumed.dispose();
    }
  });

  it("preserves recorded results that still owe a canonical conversation result", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("read"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("current"));
    await writer.flushSavePoint(new Set(["current"]));
    ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:current`, {
      version: 2, conversationId: ctx.conversationId, toolUseId: "current", toolName: "read",
      budgetExempt: true, turnBudgetChars: 200_000, registrationOrdinal: 0, content: [{ type: "text", text: "recovered output" }], outcome: "ok",
    });
    ctx.store.append({
      aggregateId: `session:${ctx.sessionId}`, sessionId: ctx.sessionId, type: "tool.result.recorded",
      version: 3, actor: "flywheel", timestamp: Date.now(), payload: { toolUseId: "current", outcome: "ok" },
    });
    const resumed = await attachingProcess();
    try {
      await recoverFinalizedToolResultCheckpoints({
        conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
        store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store), tree: resumed,
      });
      expect((await resumed.getBranch()).filter(entry => entry.kind === "message" && entry.message.kind === "toolResult")).toHaveLength(1);
    } finally {
      resumed.dispose();
    }
  });

  it("recovers a version 3 checkpoint whose images are staged, with the images byte-exact", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("read"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("current"));
    await writer.flushSavePoint(new Set(["current"]));
    const image = { type: "image" as const, mediaType: "image/png", data: Buffer.alloc(150_000, 7).toString("base64") };
    const planned = planStoredImage(image);
    ctx.store.stageSessionContentNodes(ctx.sessionId, planned.nodes);
    ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:current`, {
      version: 3, conversationId: ctx.conversationId, toolUseId: "current", toolName: "read",
      budgetExempt: true, turnBudgetChars: 200_000, registrationOrdinal: 0, content: [{ type: "text", text: "shot" }, planned.stored], outcome: "ok",
    });
    const resumed = await attachingProcess();
    try {
      await recoverFinalizedToolResultCheckpoints({
        conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
        store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store), tree: resumed,
      });
      const results = (await resumed.getBranch()).flatMap(entry => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : []);
      expect(results.map(message => message.content)).toEqual([[{ type: "text", text: "shot" }, image]]);
      expect(ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result")).toEqual([]);
    } finally {
      resumed.dispose();
    }
  });

  it("retires a nested live writer's cell with the commit of its own conversation", async () => {
    const conversationId = "child-conversation";
    const child = await createConversationTree({
      conversationId, sessionId: ctx.sessionId, store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store),
    });
    try {
      const writer = createConversationTreeWriter({ tree: child });
      await writer.commitUserTurn(userMessage("read"));
      writer.beginTurn();
      await writer.enqueueMessage(assistantToolUseMessage("nested"));
      await writer.flushSavePoint(new Set(["nested"]));
      const key = `${conversationId}:nested`;
      ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", key, {
        version: 2, conversationId, toolUseId: "nested", parentToolUseId: "parent", toolName: "read",
        budgetExempt: true, turnBudgetChars: 200_000, registrationOrdinal: 0, content: [{ type: "text", text: "output" }], outcome: "ok",
      });
      ctx.store.append({
        aggregateId: `session:${ctx.sessionId}`, sessionId: ctx.sessionId, type: "tool.result.recorded",
        version: 3, actor: "flywheel", timestamp: Date.now(), payload: { toolUseId: "nested", outcome: "ok", parentToolUseId: "parent" },
      });
      const cell = ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result")[0]!;
      await writer.enqueueMessage(toolResultMessage("nested", "output"));
      await writer.flushSavePoint(undefined, [{ kind: "finalized-tool-result", key, expectedRaw: cell.raw }]);
      expect(ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result")).toEqual([]);
      expect((await child.getBranch()).filter(entry => entry.kind === "message" && entry.message.kind === "toolResult")).toHaveLength(1);
    } finally {
      child.dispose();
    }
  });

  it.each(["ok", "error", "interrupted"] as const)("recovers %s reference evidence without putting display patches in provider history", async outcome => {
      const stage = async (nodes: Parameters<typeof ctx.store.stageSessionContentNodes>[1]) => {
        ctx.store.stageSessionContentNodes(ctx.sessionId, nodes);
      };
      const file = await buildMutationFileEvidence({
        mutationId: "mutation-recovered", path: "large.txt",
        before: { kind: "text", text: "a".repeat(40_000) },
        after: { kind: "text", text: "b".repeat(40_000) },
      }, stage);
      if (!file) throw new Error("expected mutation");
      const mutationEvidence = await buildMutationEvidence([{ kind: "applied", file }], stage);
      const details = {
        mutationEvidence,
        ...(outcome === "ok" ? {} : { displayContent: "tool display\n".repeat(300) }),
      };
      const writer = createConversationTreeWriter({ tree });
      await writer.commitUserTurn(userMessage("change the file"));
      writer.beginTurn();
      writer.enqueueMessage(assistantToolUseMessage("current"));
      await writer.flushSavePoint(new Set(["current"]));
      ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:current`, {
        version: 2,
        conversationId: ctx.conversationId,
        toolUseId: "current", toolName: "edit", registrationOrdinal: 0, budgetExempt: false, turnBudgetChars: 200_000,
        content: [{ type: "text", text: "Changed the file" }],
        outcome, details,
        executionOutputTail: "process output\n".repeat(300),
      });
      const resumed = await attachingProcess();
      await recoverFinalizedToolResultCheckpoints({
        conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
        store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store), tree: resumed,
      });
      expect(ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result")).toEqual([]);
      const facts = ctx.store.read({ aggregateId: `session:${ctx.sessionId}`, types: ["tool.result.recorded"] });
      expect(facts).toHaveLength(1);
      const fact = facts[0];
      if (!fact) throw new Error("expected recovered result");
      expect(fact).toMatchObject({ version: outcome === "ok" ? 3 : 4, payload: { outcome, details: { mutationEvidence } } });
      const resultsSlice = await asAsyncEventReadSurface(ctx.store).readSlice({
        aggregateId: `session:${ctx.sessionId}`, types: ["tool.result.recorded"],
      });
      expect(hydrateToolContentFact(fact, resultsSlice.toolContent)).toMatchObject({ version: 3, payload: { details } });
      const outputs = ctx.store.read({ aggregateId: `session:${ctx.sessionId}`, types: ["tool.execution_output.recorded"] });
      expect(outputs).toHaveLength(1);
      const output = outputs[0];
      if (!output) throw new Error("expected execution output");
      expect(output).toMatchObject({ version: 4, payload: { mutationEvidence } });
      const slice = await asAsyncEventReadSurface(ctx.store).readSlice({ aggregateId: `session:${ctx.sessionId}`, types: ["tool.execution_output.recorded"] });
      expect(hydrateToolContentFact(output, slice.toolContent)).toMatchObject({
        version: 3, payload: { output: "process output\n".repeat(300), mutationEvidence },
      });
      const results = (await resumed.getBranch()).filter(entry => entry.kind === "message" && entry.message.kind === "toolResult");
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results)).toContain("Changed the file");
      expect(JSON.stringify(results)).not.toContain(mutationEvidence.manifest.root);
      expect(JSON.stringify(results)).not.toContain("unifiedDiff");
  });

  it("replays the recorded bound over the recovered batch", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("run both"));
    writer.beginTurn();
    await writer.enqueueMessage(assistantToolUseMessage("first", "second"));
    await writer.flushSavePoint(new Set(["first", "second"]));
    for (const [index, toolUseId] of ["first", "second"].entries()) {
      ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:${toolUseId}`, {
        version: 2, conversationId: ctx.conversationId, toolUseId, toolName: "bash", budgetExempt: false, turnBudgetChars: 30_000,
        registrationOrdinal: index, content: [{ type: "text", text: `${toolUseId}\n${"x".repeat(index === 0 ? 21_000 : 20_000)}` }], outcome: "ok",
      });
    }
    const resumed = await attachingProcess();
    try {
      await recoverFinalizedToolResultCheckpoints({
        conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir),
        store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store), tree: resumed,
      });
      const results = (await resumed.getBranch()).flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message] : []);
      expect(results.filter((message) => JSON.stringify(message.content).includes("<persisted-output>")).map((message) => message.toolUseId)).toEqual(["first"]);
    } finally {
      resumed.dispose();
    }
  });

  it("retires stale checkpoints as session evidence without adding them to the current open exchange", async () => {
    const writer = createConversationTreeWriter({ tree });
    await writer.commitUserTurn(userMessage("inspect the current file"));
    writer.beginTurn();
    writer.enqueueMessage(assistantToolUseMessage("current"));
    await writer.flushSavePoint(new Set(["current"]));
    ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:stale`, {
      version: 2,
      conversationId: ctx.conversationId,
      toolUseId: "stale",
      toolName: "read_old",
      budgetExempt: true,
      turnBudgetChars: 200_000,
      registrationOrdinal: 0,
      content: [{ type: "text", text: "stale output" }],
      outcome: "ok",
    });
    ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", `${ctx.conversationId}:current`, {
      version: 2,
      conversationId: ctx.conversationId,
      toolUseId: "current",
      toolName: "read_current",
      budgetExempt: true,
      turnBudgetChars: 200_000,
      registrationOrdinal: 1,
      content: [{ type: "text", text: "current output" }],
      outcome: "ok",
    });

    const resumed = await attachingProcess();
    const base = asAsyncEventReadSurface(ctx.store);
    ctx.store.putInFlight(ctx.sessionId, "finalized-tool-result", "other:untouched", {
      version: 2, conversationId: "other", toolUseId: "untouched", toolName: "read",
      budgetExempt: true, turnBudgetChars: 200_000, registrationOrdinal: 0, content: [{ type: "text", text: "other output" }], outcome: "ok",
    });
    const readKeys: string[][] = [];
    const reader = {
      ...base,
      async readInFlight(sessionId: string, kind: string | readonly string[], keyPrefix?: string) {
        await Promise.resolve();
        const rows = await base.readInFlight(sessionId, kind, keyPrefix);
        readKeys.push(rows.map(row => row.key));
        return rows;
      },
      async aggregateSeq(aggregateId: string) {
        await Promise.resolve();
        return base.aggregateSeq(aggregateId);
      },
    };
    await recoverFinalizedToolResultCheckpoints({
      conversationId: ctx.conversationId,
      ...projectFolders(ctx.baseDir),
      sessionId: ctx.sessionId,
      store: reader,
      writer: asAsyncEventWriter(ctx.store),
      tree: resumed,
    });

    expect(readKeys).toEqual([[`${ctx.conversationId}:stale`, `${ctx.conversationId}:current`]]);
    expect(ctx.store.readInFlight(ctx.sessionId, "finalized-tool-result").map(row => row.key)).toEqual(["other:untouched"]);
    expect(ctx.store.read({ aggregateId: `session:${ctx.sessionId}`, types: ["tool.result.recorded"] })
      .map((fact) => fact.payload.toolUseId)).toEqual(["stale", "current"]);
    const results = (await resumed.getBranch()).filter((entry) => entry.kind === "message" && entry.message.kind === "toolResult");
    expect(results.map((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? entry.message.toolUseId : "")).toEqual(["current"]);
  });
});
