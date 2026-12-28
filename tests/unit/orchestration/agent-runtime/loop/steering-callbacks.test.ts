import { expect, test } from "bun:test";
import { messageInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import type { ProviderStreamEvent, StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { asModelClient } from "../_model-client.js";
import { testBaseTools } from "../../../../helpers/request-tool-surface.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { projectFolders } from "../../../../helpers/directories.js";

test("input queued by onTurnEnded prevents premature exit", async () => {
  const calls: ConversationMessage[][] = [];
  const client = asModelClient({
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    priceFor() { return { status: "unavailable", reason: "missing-rate-card" }; },
    async *streamWithTools(options: StreamOptions): AsyncGenerator<ProviderStreamEvent> {
      calls.push([...options.messages]);
      yield { kind: "text_delta", text: `reply ${calls.length}`, blockKey: "text-0" };
      yield { kind: "done", stopReason: "end_turn" };
    },
  });
  const pending: ReturnType<typeof messageInput>[] = [];
  let endTurnCalls = 0;
  const result = await runAgentLoop({
    tools: testBaseTools(),
    client,
    systemPrompt: stableSystemPrompt("test"),
    instruction: "go",
    executionCwd: "/scratch",
    ...projectFolders("/scratch"),
    userDataRoot: "/scratch/.test-account",
    providerSessionKey: "steering", promptCacheKey: "steering",
    artifactScopeId: "steering", retrievalSessionId: "steering",
    persistence: { history: { append: () => {} } },
    seed: { kind: "fresh" },
    onEvent: () => {},
    inputSource: { drainPending: () => pending.shift() ?? null },
    lifecycle: {
      onTurnEnded: () => {
        endTurnCalls++;
        if (endTurnCalls === 1) pending.push(messageInput("follow-up task"));
      },
    },
  });

  expect(result.kind).toBe("completed");
  expect(calls).toHaveLength(2);
  expect(endTurnCalls).toBe(2);
  expect(calls[1]?.at(-1)).toEqual({ kind: "user", content: "follow-up task" });
});
