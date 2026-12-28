import { describe, expect, test } from "bun:test";

import { type InputSource, messageInput, type TurnEndedContext } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { assemblyPinned, RequestToolMap, testBaseTools } from "../../../../helpers/request-tool-surface.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { WorkflowInjectionQueue } from "../../../../../src/orchestration/workflow-host/execution/injection-queue.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types.js";
import { createWorkflowLoopObservers } from "../../../../../src/orchestration/workflow-host/execution/loop-observers.js";
import { HandoffCorrectionExhausted } from "../../../../../src/orchestration/agent-runtime/handoff-failures.js";
import { makeCaptureClient } from "./_loop-fixtures.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { createProcessTool } from "../../../../../src/orchestration/agent-runtime/tools/sessions/process.js";
import { ChatTurnMailbox } from "../../../../../src/orchestration/chat/turn-mailbox.js";
import { projectFolders } from "../../../../helpers/directories.js";

const loopIdentity = { userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), providerSessionKey: "handoff-invariant", promptCacheKey: "handoff-invariant", artifactScopeId: "handoff-invariant", retrievalSessionId: "handoff-invariant" };

function queueSource(): InputSource & { enqueue(text: string): void } {
  const queue: string[] = [];
  return {
    enqueue(text) { queue.push(text); },
    drainPending() {
      if (queue.length === 0) return null;
      return messageInput(queue.splice(0).join("\n\n"));
    },
  };
}

describe("agent-loop handoff invariant", () => {
  test("an admitted handoff completes after its durable result without consuming input or executing later calls", async () => {
    const queue = new WorkflowInjectionQueue();
    let executed = 0;
    let closed = 0;
    let readsAfterStart = 0;
    const writes: string[] = [];
    const extra: RuntimeTool = { name: "later", action: "ui_meta", description: "later", inputSchema: { type: "object", properties: {} }, isConcurrencySafe: true,
      execute: async () => { executed++; return { content: "ran", outcome: "ok" }; } };
    const { client, capturedMessages } = makeCaptureClient([{ events: [
      { kind: "tool_input_start", toolUseId: "finish", name: "handoff" },
      { kind: "tool_use", toolCall: { id: "finish", name: "handoff", input: { summary: "done" } } },
      { kind: "tool_use", toolCall: { id: "late", name: "later", input: {} } },
      { kind: "done", stopReason: "tool_use" },
    ] }]);
    const result = await runAgentLoop({
      client, systemPrompt: stableSystemPrompt("test"), instruction: "go", executionCwd: "/scratch", ...loopIdentity,
      persistence: { history: { append(message) { writes.push(JSON.stringify(message)); } } },
      seed: { kind: "fresh" }, handoff: { onContent() {} }, onEvent() {},
      inputSource: { drainPending() { if (closed) readsAfterStart++; return queue.drainPending(); } },
      lifecycle: { onHandoffStarted() { closed++; queue.enqueue("queued before closure"); queue.handoffStarted(); } },
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!], ["later", extra]]),
      flushCanonicalMessages: async () => {},
    });
    expect(result).toEqual({ kind: "completed" });
    expect([closed, executed, readsAfterStart, capturedMessages.length]).toEqual([1, 0, 0, 1]);
    expect(writes.join("\n")).toContain("session ended");
    expect(writes.join("\n")).not.toContain("queued before closure");
  });

  test("a refused stream-start handoff keeps input open and retains its refusal after the owed result commits", async () => {
    const queue = new WorkflowInjectionQueue();
    const done = Promise.withResolvers<BackgroundWorkResult>();
    const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: (text) => { queue.enqueue(text, { silent: true }); } }));
    background.tasks.track({ done: done.promise, meta: { id: "review", type: "subagent", description: "Nested review" } });
    let closed = 0;
    const writes: string[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "tool_input_start", toolUseId: "refused", name: "handoff" },
        { kind: "tool_use", toolCall: { id: "refused", name: "handoff", input: { summary: "early" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      { events: [{ kind: "tool_use", toolCall: { id: "accepted", name: "handoff", input: { summary: "done" } } }, { kind: "done", stopReason: "tool_use" }] },
    ]);
    const result = await runAgentLoop({
      client, systemPrompt: stableSystemPrompt("test"), instruction: "go", executionCwd: "/scratch", ...loopIdentity,
      seed: { kind: "fresh" }, persistence: { history: { append(message) { writes.push(JSON.stringify(message)); } } },
      inputSource: queue, background, handoff: { onContent() {} },
      lifecycle: { onHandoffStarted() { closed++; queue.handoffStarted(); } },
      onEvent(event) {
        if (event.kind !== "tool_input_start") return;
        expect(closed).toBe(0);
        queue.enqueueMessage("parent reply before admitted handoff");
        done.resolve({ status: "completed", content: "reviewed" });
        void done.promise.then(() => { background.tasks.deliverDurableSubagentNotification({ text: "reviewed", key: "subagent-completions:review", completionRunIds: ["review"] }); });
      },
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!]]),
    });
    expect(result).toEqual({ kind: "completed" });
    expect(closed).toBe(1);
    expect(capturedMessages).toHaveLength(2);
    expect(JSON.stringify(capturedMessages[1])).toContain("parent reply before admitted handoff");
    expect(writes.join("\n")).toContain("Nested review");
  });

  const chatBackground = (mailbox: ChatTurnMailbox) => createBackgroundExecutionOwner(createBackgroundWorkRegistry({
    kind: "chat", pendingInput: () => mailbox.hasPending,
    enqueueNotification: (text) => { mailbox.enqueueSilentSystem(text); },
  }));
  test("a one-shot loop waits for work it owns and seals the reply that incorporates its result", async () => {
    const mailbox = new ChatTurnMailbox();
    const background = chatBackground(mailbox);
    const finish = Promise.withResolvers<BackgroundWorkResult>();
    const sealed: string[] = [];
    const work: RuntimeTool = {
      name: "launch", action: "ui_meta", description: "Launch owned work", inputSchema: { type: "object", properties: {} },
      isConcurrencySafe: false,
      async execute() {
        background.tasks.track({ done: finish.promise, meta: { id: "owned-work", type: "subagent", description: "owned work" } });
        return { content: "launched", outcome: "ok" };
      },
    };
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "tool_use", toolCall: { id: "launch", name: "launch", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
      { events: [{ kind: "text_delta", text: "waiting for the owned work", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
      // The first such end gets the ordinary pending-work nudge, and the second waits, as in interactive chat.
      { events: [{ kind: "text_delta", text: "still waiting", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
      { events: [{ kind: "text_delta", text: "answer from the owned work", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ]);
    const parked = Promise.withResolvers<void>();
    const running = runAgentLoop({
      lifecycle: { onTurnParked: () => { parked.resolve(); } },
      client, systemPrompt: stableSystemPrompt("test"), instruction: "go", executionCwd: "/scratch", ...loopIdentity,
      persistence: { history: { append() {} } }, seed: { kind: "fresh" }, onEvent() {},
      inputSource: mailbox, background, completeOnIdle: { seal: (reply) => { sealed.push(reply); return true; } },
      tools: new RequestToolMap([["launch", work]]),
    });
    await parked.promise;
    expect(capturedMessages).toHaveLength(3);
    expect(sealed).toEqual([]);
    // The child's completion reaches its parent through reconciliation.
    void finish.promise.then(() => { background.tasks.deliverDurableSubagentNotification({ text: "owned work result", key: "subagent-completions:owned-work", completionRunIds: ["owned-work"] }); });
    finish.resolve({ status: "completed", content: "owned work result" });
    const result = await running;
    expect(result.kind).toBe("completed");
    expect(sealed).toEqual(["answer from the owned work"]);
    expect(JSON.stringify(capturedMessages.at(-1))).toContain("owned work result");
  });

  test("a one-shot loop takes input that arrived before the seal instead of completing", async () => {
    const mailbox = new ChatTurnMailbox();
    const sealed: string[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [{ kind: "text_delta", text: "first answer", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
      { events: [{ kind: "thinking_delta", text: "check", blockKey: "thinking" }, { kind: "text_delta", text: "answer with the late input", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ]);
    const result = await runAgentLoop({
      client, systemPrompt: stableSystemPrompt("test"), instruction: "go", executionCwd: "/scratch", ...loopIdentity,
      persistence: { history: { append() {} } }, seed: { kind: "fresh" }, onEvent() {},
      inputSource: mailbox, background: chatBackground(mailbox), tools: new RequestToolMap(),
      completeOnIdle: { seal: (reply) => {
        if (reply === "first answer") { mailbox.enqueueNextTurn("late input"); return false; }
        sealed.push(reply);
        return true;
      } },
    });
    expect(result.kind).toBe("completed");
    expect(sealed).toEqual(["answer with the late input"]);
    expect(capturedMessages).toHaveLength(2);
    expect(JSON.stringify(capturedMessages[1])).toContain("late input");
  });

  test("a worker without a wait source gets a direct handoff reminder after a text reply", async () => {
    const handoffs: unknown[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "forgot to handoff", blockKey: "text" },
        { kind: "done", stopReason: "end_turn" },
      ] },
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "handoff", input: { summary: "done" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
    ]);

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "go",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {},
      inputSource: queueSource(),
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!]]),
    });

    expect(result.kind).toBe("completed");
    expect(handoffs).toEqual([{ summary: "done" }]);
    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[1]?.at(-1)).toEqual(expect.objectContaining({ kind: "user" }));
    expect(capturedMessages[1]?.at(-1)?.content).toContain("handoff");
  });

  test("a terminating tool cannot substitute for a required handoff", async () => {
    const makeTerminateTool = (): RuntimeTool => ({
      name: "finisher",
      action: "ui_meta",
      isConcurrencySafe: true,
      description: "finisher tool",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ content: "done", outcome: "ok", terminate: true }),
    });
    const handoffs: unknown[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "finisher", input: {} } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_2", name: "handoff", input: { summary: "done" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
    ]);

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "go",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {},
      tools: new RequestToolMap([
        ["finisher", makeTerminateTool()],
        ["handoff", testBaseTools().get("handoff")!],
      ]),
    });

    expect(result.kind).toBe("completed");
    expect(handoffs).toEqual([{ summary: "done" }]);
    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[1]?.at(-1)?.kind).toBe("user");
    expect(JSON.stringify(capturedMessages[1]?.at(-1)?.content)).toContain("handoff");
  });

  test("a queued compact without checkpoint tools still allows the worker to hand off", async () => {
    const handoffs: unknown[] = [];
    const { client } = makeCaptureClient(
      [
        { events: [
          { kind: "text_delta", text: "Checkpoint saved.", blockKey: "checkpoint" },
          { kind: "done", stopReason: "end_turn" },
        ] },
        { events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "handoff", input: { summary: "done" } } },
          { kind: "done", stopReason: "tool_use" },
        ] },
      ],
      {},
    );

    const injectionQueue = new WorkflowInjectionQueue();
    injectionQueue.enqueueCompact();

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "go",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {},
      inputSource: injectionQueue,
      tools: await assemblyPinned(new RequestToolMap([["handoff", testBaseTools().get("handoff")!]])),
    });

    expect(result.kind).toBe("completed");
    expect(handoffs).toEqual([{ summary: "done" }]);
  });

  // Regression: workflow-worker session 61bdfd1d1cfd parked indefinitely after a
  // text-only end_turn because the handoff watchdog ran a 3-turn grace counter.
  // With no producer to wake the queue, the loop deadlocked. The observer now
  // nudges immediately on every text-only turn; the subagent gate inside
  // createWorkflowLoopObservers is responsible for suppressing nudges only when
  // subagents are legitimately in-flight. This test exercises the full worker
  // wrapper, not just the bare handoff observer.
  test("a workflow worker with no pending tasks gets an immediate handoff reminder", async () => {
    const handoffs: unknown[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "Workflow created. The user can run /workflow start.", blockKey: "text" },
        { kind: "done", stopReason: "end_turn" },
      ] },
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "handoff", input: { summary: "done" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
    ]);

    const injectionQueue = new WorkflowInjectionQueue();
    const backgroundTasks = createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: (text) => { injectionQueue.enqueue(text, { silent: true }); },
    });
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      backgroundTasks,
      emit: () => {},
      sessionId: "wf-regression",
    });

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "produce handoff",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {},
      inputSource: observers.inputSource,
      lifecycle: {
        onTurnEnded: observers.onTurnEnded,
      },
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!]]),
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[1]?.at(-1)?.content).toContain("handoff");
    expect(handoffs).toEqual([{ summary: "done" }]);
  });

  test("workflow worker: a third text-only end without a handoff ends the loop with a broken handoff contract", async () => {
    const textOnly = (text: string) => ({ events: [
      { kind: "text_delta" as const, text, blockKey: "text" },
      { kind: "done" as const, stopReason: "end_turn" as const },
    ] });
    const { client, capturedMessages } = makeCaptureClient([textOnly("one"), textOnly("two"), textOnly("three"), textOnly("never sent")]);
    const injectionQueue = new WorkflowInjectionQueue();
    const observers = createWorkflowLoopObservers({ parentChannel: true, injectionQueue, emit: () => {}, sessionId: "wf-reminder-cap" });

    const run = runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "produce handoff",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: () => {} },
      onEvent: () => {},
      inputSource: observers.inputSource,
      lifecycle: { onTurnEnded: observers.onTurnEnded },
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!]]),
    });

    await expect(run).rejects.toBeInstanceOf(HandoffCorrectionExhausted);
    expect(capturedMessages).toHaveLength(3);
  });

  // PI-AGENT-138: at its turn budget a workflow agent gets its handoff reminders in handoff-only exhaustion turns,
  // and it fails only after three stops in a row without a handoff (PI-AGENT-115).
  const unknownCall = { events: [
    { kind: "tool_use" as const, toolCall: { id: "tc_read", name: "read", input: {} } },
    { kind: "done" as const, stopReason: "tool_use" as const },
  ] };
  const prose = { events: [{ kind: "text_delta" as const, text: "I am finished.", blockKey: "text" }, { kind: "done" as const, stopReason: "end_turn" as const }] };
  const handoffCall = { events: [
    { kind: "tool_use" as const, toolCall: { id: "tc_handoff", name: "handoff", input: { summary: "capped" } } },
    { kind: "done" as const, stopReason: "tool_use" as const },
  ] };
  function cappedWorker(responses: Parameters<typeof makeCaptureClient>[0], observers: { inputSource: InputSource; onTurnEnded: (ctx: TurnEndedContext) => void | Promise<void> }, extra: Partial<Parameters<typeof runAgentLoop>[0]> = {}) {
    const { client, capturedMessages } = makeCaptureClient(responses);
    const handoffs: unknown[] = [];
    const run = runAgentLoop({
      client, systemPrompt: stableSystemPrompt("test"), instruction: "produce handoff", executionCwd: "/scratch", ...loopIdentity,
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {}, inputSource: observers.inputSource, lifecycle: { onTurnEnded: async (ctx) => { await observers.onTurnEnded(ctx); } },
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!]]), maxLLMCalls: 1, ...extra,
    });
    return { run, capturedMessages, handoffs };
  }

  test("workflow worker at its turn budget: a stop without a handoff is reminded and the next exhaustion turn hands off", async () => {
    const observers = createWorkflowLoopObservers({ parentChannel: true, injectionQueue: new WorkflowInjectionQueue(), emit: () => {}, sessionId: "wf-budget-reminder" });
    const worker = cappedWorker([unknownCall, prose, handoffCall], observers);

    await expect(worker.run).resolves.toEqual({ kind: "budget_exhausted" });
    expect(worker.handoffs).toEqual([{ summary: "capped" }]);
    expect(worker.capturedMessages).toHaveLength(3);
    const reminded = JSON.stringify(worker.capturedMessages[2]);
    expect(reminded).toContain("your last turn ended without a handoff");
    expect(reminded.lastIndexOf("Only handoff runs now")).toBeGreaterThan(reminded.indexOf("I am finished."));
  });

  test("workflow worker at its turn budget: a third stop in a row without a handoff breaks its handoff contract", async () => {
    const observers = createWorkflowLoopObservers({ parentChannel: true, injectionQueue: new WorkflowInjectionQueue(), emit: () => {}, sessionId: "wf-budget-cap" });
    const worker = cappedWorker([unknownCall, prose, prose, prose, handoffCall], observers);

    await expect(worker.run).rejects.toBeInstanceOf(HandoffCorrectionExhausted);
    expect(worker.capturedMessages).toHaveLength(4);
  });

  test("an agent whose reminders never run out ends at its turn budget after three stops without a handoff", async () => {
    const source = queueSource();
    const worker = cappedWorker([unknownCall, prose, prose, prose, handoffCall], { inputSource: source, onTurnEnded: () => { source.enqueue("Call handoff."); } });

    await expect(worker.run).resolves.toEqual({ kind: "budget_exhausted" });
    expect(worker.capturedMessages).toHaveLength(4);
    expect(worker.handoffs).toEqual([]);
  });

  test("workflow worker at its turn budget: the exhaustion turn waits for running work and its result before it hands off", async () => {
    const { promise, resolve } = Promise.withResolvers<BackgroundWorkResult>();
    const injectionQueue = new WorkflowInjectionQueue();
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: (text) => { injectionQueue.enqueue(text, { silent: true }); } });
    backgroundTasks.track({ done: promise, meta: { id: "reviewer-1", type: "subagent", description: "Review implementation" } });
    const observers = createWorkflowLoopObservers({ parentChannel: true, injectionQueue, backgroundTasks, emit: () => {}, sessionId: "wf-budget-background" });
    const worker = cappedWorker([unknownCall, handoffCall], observers, { background: createBackgroundExecutionOwner(backgroundTasks) });
    await Bun.sleep(0);
    expect(worker.capturedMessages).toHaveLength(1);
    void promise.then(() => { backgroundTasks.deliverDurableSubagentNotification({ text: "review passed", key: "subagent-completions:reviewer-1", completionRunIds: ["reviewer-1"] }); });
    resolve({ status: "completed", content: "review passed" });

    await expect(worker.run).resolves.toEqual({ kind: "budget_exhausted" });
    expect(worker.handoffs).toEqual([{ summary: "capped" }]);
    expect(worker.capturedMessages).toHaveLength(2);
    expect(JSON.stringify(worker.capturedMessages[1])).toContain("review passed");
  });

  test("workflow worker: active subagent blocks clean exit until notification arrives", async () => {
    const handoffs: unknown[] = [];
    const { promise, resolve } = Promise.withResolvers<BackgroundWorkResult>();
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "Waiting for reviewer.", blockKey: "text" },
        { kind: "tool_use", toolCall: { id: "wait-reviewer", name: "process", input: { action: "wait", soft_timeout: 30 } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "handoff", input: { summary: "done" } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
    ]);
    const injectionQueue = new WorkflowInjectionQueue();
    const backgroundTasks = createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: (text) => { injectionQueue.enqueue(text, { silent: true }); },
    });
    backgroundTasks.track({
      done: promise,
      meta: { id: "reviewer-1", type: "subagent", description: "Review implementation" },
    });
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      backgroundTasks,
      emit: () => {},
      sessionId: "wf-background-gate",
    });

    const parked = Promise.withResolvers<void>();
    const run = runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "produce handoff",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      onEvent: () => {},
      inputSource: observers.inputSource,
      lifecycle: {
        onTurnEnded: observers.onTurnEnded,
        onTurnParked: () => { parked.resolve(); },
      },
      background: createBackgroundExecutionOwner(backgroundTasks),
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!], ["process", createProcessTool(backgroundTasks)]]),
    });
    await parked.promise;
    expect(capturedMessages).toHaveLength(1);
    // The child's completion reaches its parent through reconciliation.
    void promise.then(() => { backgroundTasks.deliverDurableSubagentNotification({ text: "review passed", key: "subagent-completions:reviewer-1", completionRunIds: ["reviewer-1"] }); });
    resolve({ status: "completed", content: "review passed" });

    await expect(run).resolves.toEqual({ kind: "completed" });
    expect(handoffs).toEqual([{ summary: "done" }]);
    expect(capturedMessages).toHaveLength(2);
    expect(JSON.stringify(capturedMessages[1]?.at(-1)?.content)).toContain("review passed");
  });

  test("workflow worker: aborting the runner signal while parked on active subagents stops without nudge", async () => {
    const handoffs: unknown[] = [];
    const { promise } = Promise.withResolvers<BackgroundWorkResult>();
    const { client, capturedMessages } = makeCaptureClient([
      { events: [
        { kind: "text_delta", text: "Waiting for reviewer.", blockKey: "text" },
        { kind: "tool_use", toolCall: { id: "wait-reviewer", name: "process", input: { action: "wait", soft_timeout: 30 } } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      { events: [
        { kind: "text_delta", text: "should not run", blockKey: "text" },
        { kind: "done", stopReason: "end_turn" },
      ] },
    ]);
    const injectionQueue = new WorkflowInjectionQueue();
    const backgroundTasks = createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: (text) => { injectionQueue.enqueue(text, { silent: true }); },
    });
    backgroundTasks.track({
      done: promise,
      meta: { id: "reviewer-1", type: "subagent", description: "Review implementation" },
    });
    const observers = createWorkflowLoopObservers({
      parentChannel: true,
      injectionQueue,
      backgroundTasks,
      emit: () => {},
      sessionId: "wf-background-aborted",
    });

    const abort = new AbortController();
    const parked = Promise.withResolvers<void>();
    const run = runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "produce handoff",
      executionCwd: "/scratch",
      ...loopIdentity,
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handoffs.push(content); } },
      signal: abort.signal,
      onEvent: () => {},
      inputSource: observers.inputSource,
      lifecycle: {
        onTurnEnded: observers.onTurnEnded,
        onTurnParked: () => { parked.resolve(); },
      },
      background: createBackgroundExecutionOwner(backgroundTasks),
      tools: new RequestToolMap([["handoff", testBaseTools().get("handoff")!], ["process", createProcessTool(backgroundTasks)]]),
    });
    await parked.promise;
    expect(capturedMessages).toHaveLength(1);
    abort.abort();

    await expect(run).resolves.toEqual({ kind: "aborted" });
    expect(handoffs).toEqual([]);
    expect(capturedMessages).toHaveLength(1);
  });
});
