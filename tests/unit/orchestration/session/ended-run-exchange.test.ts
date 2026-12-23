import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types";
import { createConversationTreeWriter } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-writer";
import { holdQueuedBackgroundNotification, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications";
import type { ConversationEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types";
import { assistantToolUseMessage, attachingProcess, createSavePointContext, disposeSavePointContext, userMessage, type SavePointTestContext } from "./_save-point-fixtures";

// A run can end before the results of its last calls are saved, as one does
// when the store refuses their write. The writer is then idle with the
// exchange open, and the next idle commit closes it before it lands.

let ctx: SavePointTestContext;

beforeEach(async () => {
  ctx = await createSavePointContext();
});

afterEach(async () => {
  await disposeSavePointContext(ctx);
});

function recordSessionFact(type: string, payload: { readonly [key: string]: unknown }, version = type === "tool.result.recorded" ? 3 : 1): void {
  ctx.store.append({ aggregateId: `session:${ctx.sessionId}`, sessionId: ctx.sessionId, type, version, timestamp: Date.now(), actor: "flywheel", payload });
}

/** A turn whose assistant barrier committed call t1, made by a request of
 *  this conversation, and whose run then ended without a result for it. */
async function endRunWithoutResult(): Promise<ReturnType<typeof createConversationTreeWriter>> {
  const writer = createConversationTreeWriter({ tree: ctx.tree });
  await writer.commitUserTurn(userMessage("compare the files"));
  writer.beginTurn();
  recordSessionFact("model.requested", {
    requestId: "request-1",
    identity: { providerSessionKey: ctx.conversationId, conversationId: ctx.conversationId },
    turn: 1, model: "test-model", accessProvider: "openai_api", modelFamily: "openai", interactionProfileId: "default",
  }, 6);
  recordSessionFact("tool.input.completed", { toolUseId: "t1", toolName: "search", modelRequestId: "request-1", input: {} });
  await writer.enqueueMessage(assistantToolUseMessage("t1"));
  await writer.flushSavePoint(new Set(["t1"]));
  await writer.endTurn();
  return writer;
}

function entryLabels(branch: readonly ConversationEntry[]): string[] {
  return branch.map((entry) => {
    if (entry.kind !== "message") return entry.kind;
    const { message } = entry;
    if (message.kind === "toolResult") return `toolResult:${message.toolUseId}:${message.interrupted === true ? "interrupted" : "ok"}`;
    return message.kind === "user" ? `user:${String(message.content).slice(0, 24)}` : message.kind;
  });
}

describe("a run that ended before its results were saved", () => {
  it("closes the calls it never answered before a background completion lands behind them", async () => {
    const writer = await endRunWithoutResult();

    const key = "workflow-completion:w1";
    await writer.commitUserTurn({ kind: "user", content: "Workflow completed", origin: "system", backgroundNotificationIds: [key], replyRequired: true }, key);

    expect(entryLabels(await ctx.tree.getBranch())).toEqual([
      "user:compare the files",
      "assistant",
      "toolResult:t1:interrupted",
      "user:Workflow completed",
    ]);
  });

  it("is closed on reopen ahead of its crash record and the completions held for it", async () => {
    await endRunWithoutResult();
    // Activation's repair records the call's interrupted outcome, and the
    // completion that arrived meanwhile waits in its cell.
    recordSessionFact("tool.result.recorded", { toolUseId: "t1", outcome: "interrupted" });
    await holdQueuedBackgroundNotification(asAsyncEventWriter(ctx.store), ctx.sessionId, ctx.conversationId, "Workflow completed", "workflow-completion:w1");

    const resumed = await attachingProcess(ctx);
    await createConversationTreeWriter({ tree: resumed }).commitUserTurn(userMessage("carry on"));

    const branch = await resumed.getBranch();
    expect(entryLabels(branch)).toEqual([
      "user:compare the files",
      "assistant",
      "toolResult:t1:interrupted",
      "user:The process running this",
      "user:Workflow completed",
      "user:carry on",
    ]);
    const record = branch.at(-3);
    expect(record?.kind === "message" && record.message.kind === "user" ? String(record.message.content) : "").toContain("search");
    expect(ctx.store.readInFlight(ctx.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toHaveLength(0);
  });
});
