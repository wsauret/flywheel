import { describe, it, expect } from "bun:test";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import {
  createFilteredSubagentStream,
  createSubagentStats,
  type SubagentTextState,
} from "../../../../../src/orchestration/modules/subagents/execution/result/stream-filter.js";

interface UnknownRecord { [key: string]: unknown }

// "Failing at the reader" (ARCH-BOUNDARIES-004): the filter reads subagent cost/token
// attribution off the typed `model.turn.completed` member of RuntimeEvent --
// the single source of truth -- rather than re-casting an ad-hoc shape and
// `?? 0`-zeroing fields. These tests prove the typed read survives a round trip
// through the schema-validated event factory.

function makeTextState(): SubagentTextState {
  return { finalAssistantText: "" };
}

type AssistantBlock = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: UnknownRecord } | { type: "thinking"; thinking: string };

function assistantMessage(content: AssistantBlock[]): RuntimeEvent {
  return createRuntimeEvent("model.assistant_message.recorded", { type: "model.assistant_message.recorded", message: { content } });
}

describe("createFilteredSubagentStream final assistant text", () => {
  function observe(messages: AssistantBlock[][]): string {
    const textState = makeTextState();
    const filtered = createFilteredSubagentStream({ onRenderEvent: () => {}, agentType: "test-agent", stats: createSubagentStats(), textState });
    for (const content of messages) filtered(assistantMessage(content));
    return textState.finalAssistantText;
  }

  it("clears narration when a later message calls tools without text", () => {
    expect(observe([
      [{ type: "text", text: "I will read the file." }, { type: "tool_use", id: "call_1", name: "read", input: {} }],
      [{ type: "tool_use", id: "call_2", name: "handoff", input: {} }],
    ])).toBe("");
  });

  it("keeps all answer blocks when a later message holds only thinking", () => {
    expect(observe([
      [{ type: "text", text: "First part." }, { type: "text", text: "Second part." }],
      [{ type: "thinking", thinking: "nothing more to add" }],
    ])).toBe("First part.\n\nSecond part.");
  });
});

describe("createFilteredSubagentStream result accounting", () => {
  it("falls back to 0 only when the runtime fact genuinely omits the optional field", () => {
    const stats = createSubagentStats();
    const filtered = createFilteredSubagentStream({
      onRenderEvent: () => {},
      agentType: "test-agent",
      stats,
      textState: makeTextState(),
    });

    // total_cost_usd and usage are optionalKey on the runtime fact; a turn that
    // legitimately omits them yields 0, and the missing-cost warning fires.
    filtered(createRuntimeEvent("model.turn.completed", { type: "model.turn.completed" }));

    expect(stats.totalCostUsd).toBe(0);
    expect(stats.totalInputTokens).toBe(0);
  });
});

describe("createFilteredSubagentStream usage forwarding", () => {
  it("forwards live usage and records all token counts without forwarding the terminal result", () => {
    const stats = createSubagentStats();
    const forwarded: string[] = [];
    const filtered = createFilteredSubagentStream({
      onRenderEvent: (event) => forwarded.push(event.type),
      agentType: "test-agent",
      stats,
      textState: makeTextState(),
    });

    // The child's live cost readings must reach the parent's event path so
    // the session budget projection ticks during the subagent run...
    filtered(
      createRuntimeEvent("model.usage.measured", {
        usage_entry: { attemptId: "00000000-0000-4000-8000-000000000001", occurredAt: "2026-09-02T00:00:00.000Z", profileId: "test", attribution: { kind: "candidate", providerId: "provider" }, spendMode: "direct_api", credentialLineage: "10000000-0000-4000-8000-000000000001", model: "test", tokens: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, classification: "real_spend", price: { kind: "priced", estimatedUsd: 0.02, rateCard: {}, provenance: "test" }, currency: "USD", coverage: "complete" },
        parent_tool_use_id: "toolu_dispatch",
        budget_stream_id: "subagent:toolu_dispatch",
      }),
    );
    // The child's terminal result stays captured in stats, while its stream
    // completion reaches the budget projection so it can retire the baseline.
    filtered(
      createRuntimeEvent("model.turn.completed", {
        type: "model.turn.completed",
        total_cost_usd: 0.02,
        billed_cost_usd: 0.02,
        usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 80, cache_creation_input_tokens: 64, reasoning_tokens: 16 },
        parent_tool_use_id: "toolu_dispatch",
      }),
    );

    expect(forwarded).toContain("model.usage.measured");
    expect(forwarded).not.toContain("model.turn.completed");
    expect(stats.totalCostUsd).toBe(0.02);
    expect(stats.totalInputTokens).toBe(100);
    expect(stats.totalOutputTokens).toBe(40);
    expect(stats.totalCacheReadTokens).toBe(80);
    expect(stats.totalCacheCreateTokens).toBe(64);
    expect(stats.totalReasoningTokens).toBe(16);
  });
});

describe("createFilteredSubagentStream tool accounting", () => {
  it("counts completed inputs, not placeholders, and reports the original inputs and outcomes", () => {
    const stats = createSubagentStats();
    const toolInput = { path: "a.ts", unused: { nested: true } };
    const content = [{ type: "text" as const, text: "result" }];
    const uses: Array<{ id: string; name: string; input: UnknownRecord }> = [];
    let observedOutcome: string | undefined;
    const filtered = createFilteredSubagentStream({
      onRenderEvent: () => {},
      agentType: "test-agent",
      stats,
      textState: makeTextState(),
      turnLog: {
        recordToolUse: (id, name, input) => uses.push({ id, name, input }),
        recordToolResult: (_id, result) => {
          observedOutcome = result;
        },
      },
    });
    const inputEvent = createRuntimeEvent("tool.input.completed", {
      type: "tool.input.completed",
      tool_use: { id: "call_1", name: "read", input: toolInput },
    });
    const resultEvent = createRuntimeEvent("tool.result.recorded", {
      type: "tool.result.recorded",
      tool_use_id: "call_1",
      content,
    });

    filtered(assistantMessage([{ type: "tool_use", id: "call_1", name: "read", input: {} }]));
    expect(stats.toolUseCount).toBe(0);
    filtered(inputEvent);
    expect(uses[0]?.input).toBe(inputEvent.data.tool_use.input);
    filtered(createRuntimeEvent("tool.input.completed", {
      type: "tool.input.completed",
      tool_use: { id: "call_2", name: "bash", input: { command: "bun run test" } },
    }));
    expect(stats.toolUseCount).toBe(2);
    expect(uses).toEqual([
      { id: "call_1", name: "read", input: toolInput },
      { id: "call_2", name: "bash", input: { command: "bun run test" } },
    ]);
    filtered(resultEvent);

    expect(observedOutcome).toBe("ok");
    filtered(createRuntimeEvent("tool.result.recorded", {
      type: "tool.result.recorded", tool_use_id: "blocked", content, is_error: true, outcome: "blocked",
    }));
    expect(observedOutcome).toBe("blocked");
    filtered(createRuntimeEvent("tool.result.available", {
      tool_use_id: "child", content, outcome: "stopped",
    }));
    expect(observedOutcome).toBe("stopped");
  });

  it("counts a validation failure only if the input did not already count its tool-use id", () => {
    // The historical group expansion folds one child per tool-use id from both
    // producer facts, and the settled group hydration asserts that fold against
    // this count, so a call rejected before execution must be counted too.
    const stats = createSubagentStats();
    const filtered = createFilteredSubagentStream({
      onRenderEvent: () => {},
      agentType: "test-agent",
      stats,
      textState: makeTextState(),
    });

    filtered(
      createRuntimeEvent("tool.input.completed", {
        type: "tool.input.completed",
        tool_use: { id: "call_1", name: "memory", input: { action: "add" } },
      }),
    );
    filtered(
      createRuntimeEvent("tool.validation.failed", {
        type: "tool.validation.failed",
        tool_use_id: "call_1",
        tool_name: "memory",
        input: { action: "add" },
        reason: "content is required for add",
      }),
    );

    expect(stats.toolUseCount).toBe(1);
    filtered(
      createRuntimeEvent("tool.validation.failed", {
        type: "tool.validation.failed",
        tool_use_id: "call_rejected",
        tool_name: "memory",
        input: { action: "add" },
        reason: "content is required for add",
      }),
    );

    expect(stats.toolUseCount).toBe(2);
  });
});
