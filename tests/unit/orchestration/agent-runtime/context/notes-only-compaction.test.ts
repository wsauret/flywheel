import { expect, test } from "bun:test";
import { buildSessionContext } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-context.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js";
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { FUNCTION_TOOL_PRESENTATION, type StreamOptions, type StreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { assemblyPinned, RequestToolMap, admitEveryTool } from "../../../../helpers/request-tool-surface.js";
import { asModelClient } from "../_model-client.js";
import { ContextLengthExceededError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { Schema } from "effect";
import { CompactionEntrySchema, MessageEntrySchema } from "../../../../../src/orchestration/session/conversation/conversation-entry-schemas.js";
import { renderSessionNotesGuidance } from "../../../../../src/infra/definitions/agent-assets/session-notes.js";
import { checkpointSave } from "../../../../helpers/checkpoint-save.js";
import { withSessionNotes } from "./_loop-fixtures.js";
import { renderSystemPrompt, stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { createConversationCheckpointOwner, emptyConversationCheckpoint } from "../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js";
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { executePreparedTool, prepareToolCall } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { makeContext } from "../tools/_fixtures.js";
import { branchBlocks } from "../../../../helpers/branch-blocks.js";
import { promptCapabilities } from "../../../../helpers/prompt-capabilities.js";
import { projectFolders } from "../../../../helpers/directories.js";

test("reset records reject summary payloads", () => {
  const decode = Schema.decodeUnknownSync(CompactionEntrySchema, { onExcessProperty: "error" });
  const base = { kind: "compaction", id: "compact", parentId: "old", sourceLeafId: "old", timestamp: "2026-01-01T00:00:00.000Z", tokensBefore: 100, tokensAfter: 0 };
  expect(decode({ ...base, mode: "reset" })).toMatchObject({ mode: "reset" });
  expect(() => decode({ ...base, mode: "reset", summary: "not allowed", retainedMessages: [] })).toThrow();
});

test("notes-only system guidance does not promise a retained summary", () => {
  const prompt = renderSessionNotesGuidance({ has: promptCapabilities([{ name: "recall" }]), role: "root" });
  expect(prompt).toContain("without a generated summary");
  expect(prompt).not.toContain("Retained generated summaries");
  expect(prompt).toContain("recall");
});

const WORKING = checkpointSave({
  currentState: "Goal\n", openQuestions: "Which boundary remains?", nextStep: "Next\n", workingNotes: "Exact working notes.\r\n",
  relevantSkills: [{ id: "verification", reason: "Check the real boundary." }], references: ["durable-request-id"],
});

// All triggers use the same opening renderer. Cover a saved update, a bounded
// save round with no write, a checkpoint above the write limit, and a reset without a save round.
for (const [trigger, checkpointState] of [
  ["manual", "complete"],
  ["automatic", "present"],
  ["overflow", "absent"],
  ["automatic", "oversized"],
  ["overflow", "present"],
  ["idle", "present"],
  ["parked manual", "present"],
] as const) {
  // A reset of a parked chat runs its save round, opens the fresh context, and requests nothing more.
  const parked = trigger === "idle" || trigger === "parked manual";
  test(`${trigger} reset, checkpoint ${checkpointState}, is durable`, async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "notes-reset-"));
    const store = createSqliteEventStore(join(projectRoot, "events.sqlite"));
    const writer = createConversationTreeWriterController({ conversationId: "conversation", sessionId: "session", ...projectFolders(projectRoot), store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) });
    let tree: Awaited<ReturnType<typeof tryOpenConversationTree>> = null;
    try {
      await writer.commitUserTurn("old task");
      writer.beginTurn();
      writer.recordCanonicalMessage({ kind: "assistant", content: "old answer ".repeat(4000) });
      if (parked) writer.recordCanonicalMessage({ kind: "user", content: "Prepare to park.", origin: "human" });
      await writer.flushSavePoint();
      const initial = await writer.buildContext({ allowAssistantTail: true });
      const requests: StreamOptions[] = [];
      const events: StreamEvent[] = [];
      const visibleMessages: string[] = [];
      let queued = false;
      let contextResets = 0;
      const factWriter = createSessionFactWriter({ sessionId: "session", writer: asAsyncEventWriter(store) });
      const checkpoint = createConversationCheckpointOwner(asAsyncEventReadSurface(store), factWriter, { kind: "session", sessionId: "session" }, "conversation");
      const noteTools = withSessionNotes(new RequestToolMap([["recall", {
        name: "recall", action: "file_read", description: "Read recorded history",
        isConcurrencySafe: true, inputSchema: { type: "object", properties: {} },
        execute: async () => ({ content: "", outcome: "ok" }),
      }]]), checkpoint).tools;
      const tools = await assemblyPinned(noteTools);
      if (checkpointState === "oversized") {
        await factWriter.record({ type: "conversation.checkpoint.updated", version: 1, actor: "flywheel", payload: { conversationId: "conversation", checkpoint: { ...emptyConversationCheckpoint(), workingNotes: "oversized working notes ".repeat(2_000) } } });
      } else if (checkpointState === "present") {
        await checkpoint.save(checkpointSave({ nextStep: "Next\n" }));
      } else if (checkpointState === "complete") {
        const context = makeContext({ executionCwd: projectRoot, capabilities: promptCapabilities([{ name: "recall" }]) });
        for (const [name, input] of [
          ["checkpoint_replace", { section: "designIntent", value: { text: "Keep the exact approved intent.", approved: true } }],
          ["checkpoint_decide", { date: "2026-10-21", words: "Use the user's exact words.", replaces: "Use a summary." }],
          ["checkpoint_save", WORKING],
        ] as const) {
          expect((await executePreparedTool(prepareToolCall({ id: name, name, input }, noteTools, admitEveryTool), context)).outcome).toBe("ok");
        }
        expect(await executePreparedTool(prepareToolCall({ id: "read", name: "checkpoint_read", input: {} }, noteTools, admitEveryTool), context))
          .toMatchObject({ outcome: "ok", content: expect.stringContaining("Goal\n") });
        expect((await executePreparedTool(prepareToolCall({
          id: "outside", name: "checkpoint_save", input: { ...WORKING, nextStep: "no", conversationId: "outside" },
        }, noteTools, admitEveryTool), context)).outcome).toBe("error");
      }
      const beforeCompaction = checkpointState === "oversized" ? await checkpoint.read() : undefined;
      const client = asModelClient({
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: trigger === "automatic" ? 10_000 : 100_000,
        outputLimit: 8000, supportsReasoning: false, toolPresentation: FUNCTION_TOOL_PRESENTATION,
        async *streamWithTools(request) {
          requests.push({ ...request, messages: [...request.messages] });
          if (trigger === "overflow" && requests.length === 1) throw normalizeProviderAttemptFailure(new ContextLengthExceededError());
          if (trigger !== "overflow" && checkpointState !== "oversized" && requests.length === (parked ? 2 : 1)) {
            yield { kind: "tool_use", toolCall: { id: "latest", name: "checkpoint_save", input: { ...checkpointState === "complete" ? WORKING : checkpointSave(), nextStep: "Saved immediately before compaction." } } } as const;
            yield { kind: "done", stopReason: "tool_use" } as const;
            return;
          }
          yield { kind: "text_delta", text: "checkpoint saved", blockKey: "text" } as const;
          yield { kind: "done", stopReason: "end_turn" } as const;
        }, priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      });
      await runAgentLoop({
        client, tools,
        systemPrompt: stableSystemPrompt("normal system"), instruction: null, executionCwd: projectRoot, userDataRoot: `${projectRoot}/.test-account`, ...projectFolders(projectRoot),
        providerSessionKey: "reset", promptCacheKey: "reset", artifactScopeId: "reset", retrievalSessionId: "reset",
        seed: { kind: "resume", priorMessages: [...initial.messages] },
        checkpoint,
        resetContribution: async () => "The module's record.",
        onContextReset: () => { contextResets += 1; },
        onSystemMessage: (content) => { visibleMessages.push(content); },
        onEvent: (event) => events.push(event), flushCanonicalMessages: () => writer.flushSavePoint(),
        persistence: { history: { append: writer.recordCanonicalMessage }, recordCompaction: async (input) => (await writer.recordCompaction(input))?.messages },
        inputSource: {
          drainPending: () => { if (trigger === "manual" && !queued) { queued = true; return compactInput(); } return null; },
          ...(parked ? { prepareWaitForInput: () => ({
            commit: async () => { if (queued) return null; queued = true; return trigger === "idle" ? { ...compactInput(), source: "idle" as const } : compactInput(); },
            cancel: async () => {},
          }) } : {}),
        },
      });
      await writer.flushSavePoint();
      tree = await tryOpenConversationTree({ conversationId: "conversation", sessionId: "session", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) });
      if (!tree) throw new Error("missing tree");
      const branch = await tree.getBranch();
      const stored = branch.find((entry) => entry.kind === "compaction");
      expect(stored).toMatchObject({ kind: "compaction", mode: "reset" });
      expect(stored && "summary" in stored).toBe(false);
      const replay = (await tree.buildContext({ allowAssistantTail: true })).messages;
      expect(JSON.stringify(replay)).not.toMatch(/old task|old answer/);
      const opening = replay[0];
      expect(opening).toMatchObject({ kind: "user", origin: "system" });
      if (opening?.kind !== "user" || typeof opening.content !== "string") throw new Error("missing checkpoint opening");
      expect(opening.content).toContain("\n\nThe module's record.\n\nA fresh context window has started");
      expect(JSON.stringify(replay).split("The module's record.")).toHaveLength(2);
      expect(visibleMessages).not.toContain(opening.content);
      const blocks = branchBlocks(branch, { executionCwd: projectRoot });
      expect(blocks.filter((block) => block.kind === "system" && block.message === opening.content)).toHaveLength(0);
      if (checkpointState === "present" || checkpointState === "complete") {
        if (checkpointState === "complete") {
          expect(opening.content).toStartWith("# Design intent (approved)\n\nKeep the exact approved intent.");
          for (const content of ["# Decisions", "2026-10-21", "Use the user's exact words.", "Replaces: Use a summary.", "# Current state\n\nGoal\n", "# Open questions\n\nWhich boundary remains?", "# Relevant skills\n\n- verification: Check the real boundary.", "# References\n\n- durable-request-id", "# Working notes\n\nExact working notes.\r\n"]) {
            expect(opening.content).toContain(content);
          }
        }
        expect(opening.content).toContain(trigger === "overflow" ? "# Next step\n\nNext\n" : "# Next step\n\nSaved immediately before compaction.");
        expect(opening.content).not.toContain("checkpoint_read");
      } else if (checkpointState === "oversized") {
        for (const section of ["# Design intent (draft)", "# Decisions", "# Current state", "# Open questions", "# Next step", "# References", "# Working notes"]) expect(opening.content).toContain(section);
        // The agent has no skill tool, so the empty skills section stays out of its opening.
        expect(opening.content).not.toContain("# Relevant skills");
        expect(opening.content).toContain("Working notes is too large to include");
        expect(opening.content).toContain('checkpoint_read({ "section": "workingNotes", "offset": 0 })');
        expect(opening.content).not.toContain("oversized working notes");
        expect(await checkpoint.read()).toEqual(beforeCompaction);
      } else {
        expect(opening.content).toContain("No checkpoint has been saved.");
        expect(await checkpoint.read()).toBeUndefined();
      }
      expect(opening.content).toContain("read-only `recall` tool");
      expect(replay.filter((message) => message.kind === "user" && typeof message.content === "string" && message.content.includes("fresh context window"))).toHaveLength(1);
      expect(events.some((event) => event.kind === "compaction_done" && event.success)).toBe(true);
      // The fresh context renders its own fixed system prompt (ARCH-CONTEXT-044).
      expect(contextResets).toBeGreaterThan(0);
      expect(requests.every((request) => renderSystemPrompt(request.systemPrompt) === "normal system")).toBe(true);
      // A save round that never saves asks until its bound of four requests before it resets unsaved.
      const checkpointRequests = requests.filter((request) => JSON.stringify(request.messages).includes("Save the checkpoint now:"));
      expect(checkpointRequests.length).toBe(trigger === "overflow" ? 0 : checkpointState === "oversized" ? 4 : 1);
      // The notice states what design intent a null one keeps.
      const intentState = checkpointState === "complete" ? "An approved design intent is saved; null keeps it and its approval." : "No design intent is saved.";
      for (const request of checkpointRequests) expect(JSON.stringify(request.messages)).toContain(intentState);
      if (parked) expect(requests).toHaveLength(2);
      else if (trigger !== "manual") {
        expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain("old task");
        expect(requests.at(-1)?.messages[0]).toEqual(opening);
      }
      if (trigger === "manual") {
        await checkpoint.save(checkpointSave({ currentState: "Changed after reset." }));
        expect((await tree.buildContext({ allowAssistantTail: true })).messages[0]).toEqual(opening);
      }
    } finally {
      tree?.dispose();
      await writer.dispose();
      store.close();
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
}

test("reset replay excludes old user messages and summaries", () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const branch = [
    { kind: "message", id: "old", parentId: null, timestamp, message: { kind: "user", content: "old task" } },
    { kind: "compaction", mode: "reset", id: "reset", parentId: "old", sourceLeafId: "old", timestamp, tokensBefore: 100, tokensAfter: 0 },
    Schema.decodeUnknownSync(MessageEntrySchema, { onExcessProperty: "error" })({
      kind: "message", id: "recovery", parentId: "reset", timestamp, message: { kind: "user", origin: "system", checkpoint: true, content: "Read session notes." },
    }),
  ] satisfies Parameters<typeof buildSessionContext>[0];
  const context = buildSessionContext(branch);
  expect(context.messages).toEqual([{ kind: "user", origin: "system", content: "Read session notes." }]);
  expect(branchBlocks(branch, { executionCwd: "/scratch" }).map((block) => block.kind === "system" ? block.message : block.kind))
    .toEqual(["userMessage", "Context compacted: 100 → 0 tokens"]);
});
