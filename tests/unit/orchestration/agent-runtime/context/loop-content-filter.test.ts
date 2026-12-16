import { describe, expect, test } from "bun:test";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { makeCaptureClient } from "./_loop-fixtures.js";
import type { ContentBlock } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";

const filtered = { events: [{ kind: "done" as const, stopReason: "content_filter" as const }] };

describe("agent loop content_filter recovery", () => {
  test("gives up after consecutive content_filter stops and surfaces a visible notice", async () => {
    const { client, capturedMessages } = makeCaptureClient([filtered, filtered, filtered]);
    const userMessages: Array<string | ContentBlock[]> = [];
    const systemMessages: Array<{ message: string; level?: "info" | "error" }> = [];
    const endings: Array<true | undefined> = [];

    const result = await runAgentLoop({
      lifecycle: { onTurnEnded: (ctx) => { endings.push(ctx.contentRefused); } },
      client,
      tools: new RequestToolMap(),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", projectRoot: "/scratch",
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      onEvent: () => {},
      onUserMessage: (content) => { userMessages.push(content); },
      onSystemMessage: (message, level) => { systemMessages.push({ message, level }); },
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
    });

    // 1 initial call + 2 capped retries, then the loop ends the turn normally.
    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(3);
    expect(userMessages).toHaveLength(3);
    expect(userMessages[1]).toContain("content filter");
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.message).toContain("Rephrase the request or try a different model");
    expect(systemMessages[0]?.message).not.toContain("session");
    expect(systemMessages[0]?.level).toBe("error");
    // The turn ends as the provider's refusal of the content, which a headless caller reports.
    expect(endings).toEqual([true]);
  });

  test("a tool turn resets the filter limit and lets the next nudged answer complete", async () => {
    const { client, capturedMessages } = makeCaptureClient([
      filtered, filtered,
      { events: [
        { kind: "tool_use", toolCall: { id: "tc_1", name: "missing_tool", input: {} } },
        { kind: "done", stopReason: "tool_use" },
      ] },
      filtered,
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
      userDataRoot: "/scratch/.test-account", projectRoot: "/scratch",
      providerSessionKey: "content-filter", promptCacheKey: "content-filter", artifactScopeId: "content-filter", retrievalSessionId: "content-filter",
      onEvent: () => {},
      onSystemMessage: (message) => { systemMessages.push(message); },
      persistence: { history: { append: () => {} } },
      seed: { kind: "fresh" },
    });

    expect(result.kind).toBe("completed");
    expect(capturedMessages).toHaveLength(5);
    expect(endings).toEqual([undefined]);
    expect(systemMessages).toHaveLength(0);
  });
});
