import { describe, expect, test } from "bun:test";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { makeCaptureClient } from "./_loop-fixtures.js";
import type { ContentBlock, ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { fromStreamError } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js";
import { toFailureReason } from "../../../../../src/orchestration/agent-runtime/runner/errors.js";
import { runWithResilience } from "../../../../../src/orchestration/agent-runtime/runner/agent-resilience.js";
import { RequestToolMap, testBaseTools } from "../../../../helpers/request-tool-surface.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import type { AgentLoopOptions } from "../../../../../src/orchestration/agent-runtime/agent-loop-types.js";
import { createAskUserTool } from "../../../../../src/orchestration/agent-runtime/tools/sessions/ask-user.js";
import { messageSessionToolDefinition } from "../../../../../src/orchestration/agent-runtime/tools/sessions/message-session.js";
import { projectFolders } from "../../../../helpers/directories.js";

const filtered = { events: [{ kind: "done" as const, stopReason: "content_filter" as const }] };

describe("agent loop content_filter recovery", () => {
  test.each([true, false])("gives up once after consecutive filter stops, Ask User available: %s", async (canAsk) => {
    const { client, capturedMessages } = makeCaptureClient([filtered, filtered, filtered]);
    const userMessages: Array<string | ContentBlock[]> = [];
    const systemMessages: Array<{ message: string; level?: "info" | "error" }> = [];
    const appended: ConversationMessage[] = [];

    const run = () => runAgentLoop({
      client,
      tools: new RequestToolMap(canAsk ? [["ask_user", createAskUserTool({
        ask: async () => ({ kind: "cancelled" }), answerQuestion() {}, cancelQuestion() {}, suspendAll: () => false,
      }, {})]] : []),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      humanFacing: true,
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      onEvent: () => {},
      onUserMessage: (content) => { userMessages.push(content); },
      onSystemMessage: (message, level) => { systemMessages.push({ message, level }); },
      persistence: { history: { append: (message) => { appended.push(message); } } },
      seed: { kind: "fresh" },
    });

    const terminalMessages: string[] = [];
    const result = await runWithResilience(async () => ({
      servedRequests: 0, durationMs: 0,
      terminal: await run().catch((error: unknown) => toFailureReason(fromStreamError(error))),
    }), { pushSystemMessage: (message) => { terminalMessages.push(message); } });
    expect(result.terminal).toMatchObject({ kind: "api_error", contentRefused: true, recovery: { kind: "none" } });
    expect(terminalMessages).toHaveLength(1);
    expect(terminalMessages[0]).toContain("/model");
    expect(capturedMessages).toHaveLength(3);
    expect(userMessages).toEqual(["work"]);
    expect(systemMessages).toEqual([]);
    const nudges = appended.filter((message) => message.kind === "user" && message.origin === "system" && message.content !== "work");
    expect(nudges).toHaveLength(2);
    expect(nudges[0]?.content).toContain("permitted approach");
    if (canAsk) expect(nudges[1]?.content).toContain("ask_user");
    else expect(nudges[1]?.content).not.toContain("ask_user");
  });

  test("a resumed turn keeps the remaining recovery opportunity private", async () => {
    const saved: ConversationMessage[] = [];
    const options: Omit<AgentLoopOptions, "client" | "seed"> = {
      tools: new RequestToolMap(),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      onEvent: () => {},
      persistence: { history: { append: (message) => { saved.push(message); } } },
    };
    const abort = new AbortController();
    let requests = 0;
    const original = makeCaptureClient([filtered, filtered], {
      onRequest: () => { if (++requests === 2) abort.abort(); },
    });
    await expect(runAgentLoop({ ...options, client: original.client, signal: abort.signal, seed: { kind: "fresh" } })).resolves.toEqual({ kind: "aborted" });

    const resumed = makeCaptureClient([filtered, filtered, filtered]);
    const echoed: Array<string | ContentBlock[]> = [];
    await expect(runAgentLoop({
      ...options, instruction: null, client: resumed.client,
      seed: { kind: "resume", priorMessages: [...saved] },
      onUserMessage: (content) => { echoed.push(content); },
    })).rejects.toMatchObject({ _tag: "ContentFiltered" });
    expect(resumed.capturedMessages).toHaveLength(2);
    expect(echoed).toEqual(["work"]);
  });

  test("a tool turn resets the filter limit and lets the next nudged answer complete", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      filtered, filtered,
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "missing_tool", input: {} } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      filtered, filtered,
      { events: [{ kind: "text_delta", text: "Recovered answer.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] },
    ]);
    const systemMessages: string[] = [];
    const endings: Array<true | undefined> = [];

    const result = await runAgentLoop({
      lifecycle: { onTurnEnded: (ctx) => { endings.push(ctx.contentRefused); } },
      client,
      tools: new RequestToolMap(),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      onEvent: () => {},
      onSystemMessage: (message) => { systemMessages.push(message); },
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(6);
    expect(endings).toEqual([undefined]);
    expect(systemMessages).toHaveLength(0);
  });

  test.each([false, true])("a worker can hand off after a filtered response, with handoff already admitted: %s", async (handoffAdmitted) => {
    const first = handoffAdmitted ? { events: [
      { kind: "tool_input_start" as const, toolUseId: "draft-handoff", name: "handoff" },
      ...filtered.events,
    ] } : filtered;
    const { client, capturedMessages } = makeCaptureClient([first, { events: [
      { kind: "tool_use", toolCall: { id: "handoff", name: "handoff", input: { summary: "completed allowed work" } } },
      ...filtered.events,
    ] }]);
    const handoffs: unknown[] = [];
    const result = await runAgentLoop({
      client, tools: new RequestToolMap([
        ["handoff", testBaseTools().get("handoff")!],
        ["message_session", { ...messageSessionToolDefinition(false, () => true), execute: async () => ({ content: "", outcome: "ok" }) }],
      ]),
      systemPrompt: stableSystemPrompt("test"), instruction: "work",
      executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      handoff: { onContent: (content) => { handoffs.push(content); } },
      persistence: { history: { append: () => {} } }, seed: { kind: "fresh" }, onEvent: () => {},
    });

    expect(result).toEqual({ kind: "completed" });
    expect(handoffs).toEqual([{ summary: "completed allowed work" }]);
    const guidance = capturedMessages[1]?.at(-1)?.content;
    if (handoffAdmitted) {
      expect(guidance).toContain("Only a corrected handoff");
      expect(guidance).not.toContain("message_session");
    } else {
      expect(guidance).toContain("message_session");
      expect(guidance).toContain("wait true");
      expect(guidance).toContain("ask the person");
    }
  });
});
