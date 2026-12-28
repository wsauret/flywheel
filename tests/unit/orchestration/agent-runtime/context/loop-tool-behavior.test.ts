import { describe, expect, test } from "bun:test";

import { messageInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { StreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { RequestToolMap, testBaseTools } from "../../../../helpers/request-tool-surface.js";
import { refusingLauncher } from "../../../../helpers/launcher-fake.js";
import { ownedSpawnProbe } from "../tools/bash/_bash-fixtures.js";
import { makeCaptureClient, withSessionNotes } from "./_loop-fixtures.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { PromptPrefixHold } from "../../../../../src/orchestration/agent-runtime/loop/turn/prompt-prefix-hold.js";
import type { StreamingEditValidationService } from "../../../../../src/orchestration/agent-runtime/tools/edit/streaming-edit-validation.js";
import { projectFolders } from "../../../../helpers/directories.js";

describe("context usage after proactive compaction", () => {
  /** One compacting run over a large resumed history, then a short answer. */
  async function runCompactingTurn(hidesContextUsage: boolean): Promise<StreamEvent[]> {
    const events: StreamEvent[] = [];
    const { client } = makeCaptureClient(
      [
        { events: [
          { kind: "tool_use", toolCall: { id: "save", name: "checkpoint_replace", input: { section: "currentState", value: "saved" } } },
          { kind: "done", stopReason: "tool_use" },
        ] },
        { events: [
          { kind: "text_delta", text: "Done.", blockKey: "text" },
          { kind: "done", stopReason: "end_turn" },
        ] },
      ],
      { contextLimit: 100_000 },
    );

    await runAgentLoop({
      client,
      ...withSessionNotes(),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
      persistence: { history: { append: () => {} } },
      seed: {
        kind: "resume",
        priorMessages: [
          { kind: "user", content: "x".repeat(340_000) },
          { kind: "assistant", content: "older answer" },
          { kind: "user", content: "newer request" },
          { kind: "assistant", content: "newer answer" },
          { kind: "user", content: "work" },
        ],
      },
      ...(hidesContextUsage ? { hidesContextUsage } : {}),
      onEvent: (event) => events.push(event),
    });
    return events;
  }

  test("reports fresh context usage between the checkpoint save and the resumed answer", async () => {
    const events = await runCompactingTurn(false);

    const doneIndex = events.findIndex((event) => event.kind === "compaction_done" && event.success);
    const contextIndex = events.findIndex((event, index) => index > doneIndex && event.kind === "context_update");
    const checkpointIndex = events.findIndex((event) => event.kind === "tool_result" && event.toolUseId === "save");
    const textIndex = events.findIndex((event) => event.kind === "text_delta" && event.text === "Done.");

    expect(doneIndex).toBeGreaterThanOrEqual(0);
    expect(checkpointIndex).toBeGreaterThanOrEqual(0);
    expect(checkpointIndex).toBeLessThan(doneIndex);
    expect(contextIndex).toBeGreaterThan(doneIndex);
    expect(contextIndex).toBeLessThan(textIndex);

    const update = events[contextIndex];
    if (update?.kind !== "context_update") throw new Error("expected context_update");
    expect(update.contextWindow).toBe(100_000);
    expect(update.promptTokens).toBeGreaterThan(0);
    expect(update.promptTokens).toBeLessThan(100_000);
  });

  test("hiding usage preserves compaction and answer events without publishing context_update", async () => {
    const events = await runCompactingTurn(true);

    expect(events.some((event) => event.kind === "context_update")).toBe(false);
    expect(events.some((event) => event.kind === "compaction_done" && event.success)).toBe(true);
    expect(events.some((event) => event.kind === "text_delta" && event.text === "Done.")).toBe(true);
  });

});

describe("stream publication", () => {
  test("a streamed delta reaches the run's sink through the attempt and the loop's one publisher only, also under a prefix hold, and a streamed edit reaches its validation", async () => {
    const validated: string[] = [];
    const streamingEditValidation = {
      openTurn: () => ({
        start: (input) => { validated.push(`start:${input.tool}`); },
        append: (input) => { validated.push(`append:${input.suffix}`); },
        retire: () => {}, reset: () => {},
      }),
      dispose: async () => {},
    } satisfies StreamingEditValidationService;
    const { client } = makeCaptureClient([{ events: [
      { kind: "tool_input_start", toolUseId: "edit-1", name: "edit" },
      { kind: "tool_input_delta", toolUseId: "edit-1", partialJson: "{\"path\"" },
      { kind: "text_delta", text: "Done.", blockKey: "text" },
      { kind: "done", stopReason: "end_turn" },
    ] }]);
    let deltaStack: string | undefined;
    let holdsEntered = 0;
    class EnteredHold extends PromptPrefixHold {
      override enter(...args: Parameters<PromptPrefixHold["enter"]>): ReturnType<PromptPrefixHold["enter"]> {
        holdsEntered += 1;
        return super.enter(...args);
      }
    }

    await runAgentLoop({
      client,
      ...withSessionNotes(),
      systemPrompt: stableSystemPrompt("test"),
      promptPrefixHold: new EnteredHold(),
      streamingEditValidation,
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "publication", promptCacheKey: "publication", artifactScopeId: "publication", retrievalSessionId: "publication",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: (event) => { if (event.kind === "text_delta") deltaStack = new Error("delta").stack; },
    });

    expect(holdsEntered).toBe(1);
    expect(validated).toEqual(["start:edit", "append:{\"path\""]);
    // The frames between the run's sink and the attempt that publishes the delta: each one is a per-chunk handler
    // that works after it forwards, such as a wrapper that adds an observer. The loop's publisher forwards a delta
    // in tail position, which JavaScriptCore drops from the stack, so none is expected.
    const frames = (deltaStack ?? "").split("\n").filter((line) => line.trim().startsWith("at "));
    const attemptFrame = frames.findIndex((line) => line.includes("assistant-turn-attempt.ts"));
    const handlerFiles = frames.slice(1, attemptFrame).map((line) => /([\w.-]+\.ts):\d+/.exec(line)?.[1]);
    expect(attemptFrame).toBeGreaterThan(0);
    expect(handlerFiles).toEqual([]);
  });
});

test("a tool starts its processes at background priority, while the loop's own launcher keeps the normal one", async () => {
  const { client } = makeCaptureClient([
    { events: [
      { kind: "tool_use", toolCall: { id: "tc_1", name: "build", input: {} } },
      { kind: "done", stopReason: "tool_use" },
    ] },
    { events: [
      { kind: "text_delta", text: "Done.", blockKey: "text" },
      { kind: "done", stopReason: "end_turn" },
    ] },
  ]);
  const probe = ownedSpawnProbe();
  const build: RuntimeTool = {
    name: "build",
    action: "ui_meta",
    isConcurrencySafe: false,
    description: "build tool",
    inputSchema: { type: "object", properties: {} },
    execute: async (_input, context) => {
      await context.spawnOwned?.(["make"], { cwd: "/scratch" });
      return { content: "built", outcome: "ok" };
    },
  };

  await runAgentLoop({
    client,
    systemPrompt: stableSystemPrompt("test"),
    instruction: "build",
    executionCwd: "/scratch",
    userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
    providerSessionKey: "tool-priority", promptCacheKey: "tool-priority", artifactScopeId: "tool-priority", retrievalSessionId: "tool-priority",
    persistence: { history: { append: () => {} } },
    seed: { kind: "fresh" },
    onEvent: () => {},
    tools: new RequestToolMap([["build", build]]),
    launcher: { ...refusingLauncher, spawnOwned: probe.spawnOwned },
  });

  expect(probe.launches).toEqual([{ cmd: ["make"], cwd: "/scratch", env: undefined, priority: "background" }]);
});

describe("terminate flag on tool result", () => {
  function makeTerminateTool(opts: { name?: string; outcome?: "ok" | "error"; terminate?: boolean } = {}): RuntimeTool {
    const name = opts.name ?? "finisher";
    return {
      name,
      action: "ui_meta",
      isConcurrencySafe: false,
      description: `${name} tool`,
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({
        content: "done",
        outcome: opts.outcome ?? "ok",
        terminate: opts.terminate ?? true,
      }),
    };
  }

  test("errored terminate result does NOT terminate", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "finisher", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "text_delta", text: "recovering", blockKey: "text" },
          { kind: "done", stopReason: "end_turn" },
        ],
      },
    ]);

    const events: StreamEvent[] = [];
    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "try to finish",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: (event) => events.push(event),
      tools: new RequestToolMap([["finisher", makeTerminateTool({ outcome: "error" })]]),
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages.length).toBe(2);
    const toolResult = events.find((event) => event.kind === "tool_result");
    expect(toolResult).toMatchObject({ kind: "tool_result", outcome: "error" });
  });

  test("a terminating tool yields to queued input and exits on confirmation without another request", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "finisher", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_2", name: "finisher", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
    ]);

    let pending = false;
    let calls = 0;
    const enqueueingFinisher: RuntimeTool = {
      ...makeTerminateTool(),
      execute: async () => {
        if (++calls === 1) pending = true;
        return { content: "done", outcome: "ok", terminate: true };
      },
    };
    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "finish but review",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: () => {},
      tools: new RequestToolMap([["finisher", enqueueingFinisher]]),
      inputSource: {
        drainPending: () => {
          if (!pending) return null;
          pending = false;
          return messageInput("please double-check before exiting");
        },
      },
    });

    expect(result.kind).toBe("completed");
    expect(calls).toBe(2);
    expect(capturedMessages).toHaveLength(2);
    expect(capturedMessages[1]?.at(-1)).toMatchObject({ kind: "user", content: "please double-check before exiting" });
  });

  test("mixed batch (terminate + non-terminate) does NOT terminate", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "finisher", input: {} } },
          { kind: "tool_use", toolCall: { id: "tc_2", name: "keep_going", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "text_delta", text: "continuing", blockKey: "text" },
          { kind: "done", stopReason: "end_turn" },
        ],
      },
    ]);

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "do both",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      onEvent: () => {},
      tools: new RequestToolMap([
        ["finisher", makeTerminateTool()],
        ["keep_going", makeTerminateTool({ name: "keep_going", terminate: false })],
      ]),
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages.length).toBe(2);
  });

  test("successful handoff terminates even when batched with non-terminating tools", async () => {
    const handedOff: unknown[] = [];
    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "handoff", input: { summary: "done" } } },
          { kind: "tool_use", toolCall: { id: "tc_2", name: "keep_going", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
    ]);

    const result = await runAgentLoop({
      client,
      systemPrompt: stableSystemPrompt("test"),
      instruction: "write and finish",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
      handoff: { onContent: (content) => { handedOff.push(content); } },
      onEvent: () => {},
      tools: new RequestToolMap([
        ["handoff", testBaseTools().get("handoff")!],
        ["keep_going", makeTerminateTool({ name: "keep_going", terminate: false })],
      ]),
    });

    expect(result.kind).toBe("completed");
    expect(handedOff).toEqual([{ summary: "done" }]);
    expect(capturedMessages).toHaveLength(1);
  });
});

describe("interrupt during tool execution", () => {
  test("consumes queued input after interrupt lands during tool execution", async () => {
    const { RunLifecycle } = await import("../../../../../src/orchestration/agent-runtime/loop/turn/run-lifecycle.js");
    const currentTurn = new RunLifecycle<void>();
    currentTurn.start((signal) => new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    }));

    const interrupterTool: RuntimeTool = {
      name: "interrupter",
      action: "ui_meta",
      isConcurrencySafe: false,
      description: "fires interrupt during execution",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        currentTurn.interrupt();
        return { content: "tool ran", outcome: "ok" };
      },
    };

    const { client, capturedMessages } = makeCaptureClient([
      {
        events: [
          { kind: "tool_use", toolCall: { id: "tc_1", name: "interrupter", input: {} } },
          { kind: "done", stopReason: "tool_use" },
        ],
      },
      {
        events: [
          { kind: "text_delta", text: "responded to queued", blockKey: "text" },
          { kind: "done", stopReason: "end_turn" },
        ],
      },
    ]);

    let waitCalls = 0;
    const inputSource = {
      drainPending: () => null,
      prepareWaitForInput: () => ({
        commit: async () => {
          waitCalls++;
          return waitCalls === 1 ? messageInput("queued message", { origin: "human" }) : null;
        },
        cancel: async () => {},
      }),
    };

    try {
      await runAgentLoop({
        client,
        systemPrompt: stableSystemPrompt("test"),
        instruction: "do work",
        executionCwd: "/scratch",
        userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
        providerSessionKey: "tool-behavior", promptCacheKey: "tool-behavior", artifactScopeId: "tool-behavior", retrievalSessionId: "tool-behavior",
        persistence: { history: { append: () => {} } },
        seed: { kind: "fresh" },
        onEvent: () => {},
        currentTurn,
        inputSource,
        tools: new RequestToolMap([["interrupter", interrupterTool]]),
      });
    } finally {
      currentTurn.abort(undefined);
    }

    expect(capturedMessages.length).toBe(2);
    const secondCall = capturedMessages[1]!;
    const queuedUser = secondCall.find(
      (m) => m.kind === "user" && m.content === "queued message",
    );
    expect(queuedUser).toBeDefined();
  });
});
