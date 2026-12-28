import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types";
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { createConversationTreeWriterController, type ConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer";
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree";
import { turnEndOfEntry, type TurnEnd, type TurnInterruption } from "../../../../src/orchestration/session/conversation/turn-end-record";
import {
  assistantToolUseMessage,
  attachingProcess,
  createSavePointContext,
  disposeSavePointContext,
  toolResultMessage,
  type SavePointTestContext,
} from "./_save-point-fixtures";
import { projectFolders } from "../../../helpers/directories.js";

// The model reads the interrupt record to decide what it may repeat. It says
// a tool call was cut only when the cut turn recorded an interrupted tool
// result; a cut model stream after every command finished says only who
// interrupted. Every caller (chat, workflow step, follow-up, subagent) writes
// through the controller's commitTurnEnd, so these cases cover each of the
// orders those callers produce. A planned replacement's cut is saved as the
// runtime's interrupt, marked planned, and its text follows the same rule.

const CUT_CLAIM = "A tool call that was running was cut";

let ctx: SavePointTestContext;
let writer: ConversationTreeWriterController;

beforeEach(async () => {
  ctx = await createSavePointContext();
  writer = createConversationTreeWriterController({
    conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir), store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store),
    projectionReader: asAsyncEventReadSurface(ctx.store),
  });
});

afterEach(async () => {
  await writer.dispose();
  await disposeSavePointContext(ctx);
});

function interruptedResult(toolUseId: string): ConversationMessage {
  return { kind: "toolResult", toolUseId, content: [{ type: "text", text: "Tool 'search' was interrupted before a result was recorded." }], interrupted: true };
}

async function landedRecord(expected: TurnEnd): Promise<string> {
  const branch = await (await attachingProcess(ctx)).getBranch();
  const records = branch.filter((entry) => entry.kind === "message" && turnEndOfEntry(entry) !== undefined);
  expect(records).toHaveLength(1);
  const record = records[0];
  if (record?.kind !== "message") throw new Error("no turn-end record landed");
  expect(turnEndOfEntry(record)).toEqual(expected);
  return typeof record.message.content === "string" ? record.message.content : "";
}

/** A turn that ran one tool call; the call finished or was cut. */
async function runToolTurn(result: ConversationMessage): Promise<void> {
  await writer.commitUserTurn("fix the parser");
  writer.beginTurn();
  await writer.recordCanonicalMessage(assistantToolUseMessage("call-1"));
  await writer.recordCanonicalMessage(result);
}

describe("the record of an interrupted turn", () => {
  it.each<{ by: TurnInterruption; urgent: boolean }>([
    { by: "person", urgent: true }, { by: "agent", urgent: true }, { by: "with-parent", urgent: true },
    { by: "runtime", urgent: false }, { by: "exit", urgent: false }, { by: "close", urgent: false },
  ])("saves the turn end of $by ahead of other sessions: $urgent", async ({ by, urgent }) => {
    const store = asAsyncEventReadSurface(ctx.store);
    const direct = asAsyncEventWriter(ctx.store);
    const marks: boolean[] = [];
    const recording: AsyncEventWriter = { ...direct, appendBatchGuarded: (events) => { marks.push(events.some((event) => event.urgent === true)); return direct.appendBatchGuarded(events); } };
    const marked = createConversationTreeWriterController({ conversationId: ctx.conversationId, sessionId: ctx.sessionId, ...projectFolders(ctx.baseDir), store, projectionReader: store, writer: recording });
    try {
      await marked.commitUserTurn("fix the parser");
      marked.beginTurn();
      await marked.commitTurnEnd(by);
      await marked.endTurn();
      await marked.commitTurnEnd(by);
      // The message, the record that waited for its turn to end, and the record of an idle conversation.
      expect(marks).toEqual([false, urgent, urgent]);
    } finally {
      await marked.dispose();
    }
  });

  it("reports the user's tool cut live and on disk without carrying it into the resumed turn", async () => {
    await runToolTurn(interruptedResult("call-1"));
    const { content } = await writer.commitTurnEnd("person");
    await writer.flushSavePoint();
    if (typeof content !== "string") throw new TypeError("expected a text turn-end record");
    expect(content).toContain("The user interrupted this turn");
    expect(content).toContain(CUT_CLAIM);
    expect(content).toBe(await landedRecord({ reason: "paused", pausedBy: "person" }));

    await writer.endTurn();
    await writer.commitSystemTurn("Continue the interrupted turn.");
    writer.beginTurn();
    await writer.commitTurnEnd("runtime");
    await writer.endTurn();
    const branch = await (await attachingProcess(ctx)).getBranch();
    const records = branch.flatMap((entry) => entry.kind === "message" && turnEndOfEntry(entry) !== undefined ? [String(entry.message.content)] : []);
    expect(records).toHaveLength(2);
    expect(records[0]).toBe(content);
    expect(records[1]).not.toContain(CUT_CLAIM);
  });

  it("names the chat closure without claiming a finished command was cut", async () => {
    await runToolTurn(toolResultMessage("call-1", "done"));
    await writer.flushSavePoint();
    const held = await writer.commitTurnEnd("close");
    await writer.flushSavePoint();
    expect(held.content).toBe("The runtime interrupted this turn before it finished, because the user closed the chat.");
    expect(held.content).not.toContain(CUT_CLAIM);
    expect(held.content).toBe(await landedRecord({ reason: "paused", pausedBy: "runtime", closed: true }));
  });

  it("records an interrupted result that settles after the runtime asks for a planned stop", async () => {
    await writer.commitUserTurn("fix the parser");
    writer.beginTurn();
    await writer.recordCanonicalMessage(assistantToolUseMessage("call-1"));
    await writer.commitTurnEnd("exit");
    await writer.recordCanonicalMessage(interruptedResult("call-1"));
    await writer.endTurn();
    const landed = await landedRecord({ reason: "paused", pausedBy: "runtime", planned: true });
    expect(landed).toContain("The runtime interrupted this turn");
    expect(landed).toContain(CUT_CLAIM);
  });

  it("reads committed results when the runtime interrupts after the turn ends", async () => {
    await runToolTurn(toolResultMessage("call-1", "done"));
    await writer.endTurn();
    const record = await writer.commitTurnEnd("runtime");
    expect(record.content).toContain("The runtime interrupted this turn");
    expect(record.content).not.toContain(CUT_CLAIM);
    expect(record.content).toBe(await landedRecord({ reason: "paused", pausedBy: "runtime" }));
  });

  it("keeps the user interrupt last even when the earlier exit cut reads the branch more slowly", async () => {
    await writer.commitUserTurn("fix the parser");
    writer.beginTurn();
    const readTail = ConversationTree.prototype.getBranchTail;
    const slowRead = Promise.withResolvers<void>();
    const branchReads = spyOn(ConversationTree.prototype, "getBranchTail").mockImplementationOnce(async function (this: ConversationTree, decides) {
      await slowRead.promise;
      return readTail.call(this, decides);
    });
    const cut = writer.commitTurnEnd("exit");
    try {
      await writer.commitTurnEnd("person");
    } finally {
      slowRead.resolve();
      branchReads.mockRestore();
    }
    await cut;
    await writer.endTurn();
    const branch = await (await attachingProcess(ctx)).getBranch();
    const ends = branch.flatMap((entry) => entry.kind === "message" ? [turnEndOfEntry(entry)].filter((end) => end !== undefined) : []);
    expect(ends).toEqual([{ reason: "paused", pausedBy: "runtime", planned: true }, { reason: "paused", pausedBy: "person" }]);
  });
});
