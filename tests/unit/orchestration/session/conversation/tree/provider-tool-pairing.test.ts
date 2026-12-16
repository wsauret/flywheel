import { describe, expect, spyOn, test } from "bun:test";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import { pairToolResultsForProvider } from "../../../../../../src/orchestration/session/conversation/tree/provider-tool-pairing.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";

const anthropic = { api: "anthropic-messages" as const, provider: "anthropic" as const, model: "claude", timestamp: 1 };

describe("pairToolResultsForProvider", () => {
  test("blank interrupted tool results are replaced with canonical tombstones", () => {
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [{ type: "tool_use", id: "call_1", name: "ask_user", input: {} }], ...anthropic },
      { kind: "toolResult", toolUseId: "call_1", content: [{ type: "text", text: "" }], isError: true, interrupted: true },
    ];

    expect(pairToolResultsForProvider(history).at(-1)).toEqual({
      kind: "toolResult",
      toolUseId: "call_1",
      isError: true,
      interrupted: true,
      content: [{ type: "text", text: "Tool 'ask_user' was interrupted before a result was recorded." }],
    });
  });

  test("keeps the first result per parallel call and synthesizes only unsatisfied ids", () => {
    const assistant = { kind: "assistant", content: [
      { type: "tool_use", id: "call_a", name: "read", input: {} },
      { type: "tool_use", id: "call_b", name: "read", input: {} },
    ], ...anthropic } satisfies ConversationMessage;
    const firstResult = { kind: "toolResult", toolUseId: "call_a", content: [{ type: "text", text: "ok" }] } satisfies ConversationMessage;
    const history: ConversationMessage[] = [
      assistant,
      firstResult,
      { kind: "toolResult", toolUseId: "call_a", content: [{ type: "text", text: "duplicate" }] },
    ];
    expect(pairToolResultsForProvider(history)).toEqual([
      assistant,
      firstResult,
      { kind: "toolResult", toolUseId: "call_b", isError: true, content: [{ type: "text", text: "No result provided" }] },
    ]);
  });

  test("assistant turns with stopReason error are dropped", () => {
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [{ type: "tool_use", id: "call_err", name: "read", input: {} }], ...anthropic, stopReason: "error" },
      { kind: "user", content: "continue" },
    ];
    expect(pairToolResultsForProvider(history)).toEqual([{ kind: "user", content: "continue" }]);
  });

  test("aborted turns are replayed with interrupted tombstones for their tool calls", () => {
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [
        { type: "text", text: "partial work" },
        { type: "tool_use", id: "call_1", name: "bash", input: {} },
      ], ...anthropic, stopReason: "aborted" },
      { kind: "user", content: "never mind" },
    ];
    const paired = pairToolResultsForProvider(history);
    expect(paired).toHaveLength(3);
    expect(paired[0]).toBe(history[0]!);
    expect(paired[1]).toEqual({
      kind: "toolResult",
      toolUseId: "call_1",
      isError: true,
      interrupted: true,
      content: [{ type: "text", text: "Tool 'bash' was interrupted before a result was recorded." }],
    });
    expect(paired[2]).toEqual({ kind: "user", content: "never mind" });
  });

  test("orphan toolResults are dropped", () => {
    const history: ConversationMessage[] = [
      { kind: "toolResult", toolUseId: "ghost", content: [{ type: "text", text: "stale" }] },
      { kind: "user", content: "fresh prompt" },
    ];
    expect(pairToolResultsForProvider(history)).toEqual([{ kind: "user", content: "fresh prompt" }]);
  });

  test("one secret-safe diagnostic reports each flush that synthesized dangling results", () => {
    const warn = spyOn(Log.create({ service: "provider-tool-pairing" }), "warn").mockImplementation(() => {});
    try {
      const history: [ConversationMessage, ConversationMessage, ConversationMessage] = [
        { kind: "assistant", content: [
          { type: "tool_use", id: "call_a", name: "read", input: { path: "/etc/passwd" } },
          { type: "tool_use", id: "call_b", name: "bash", input: { command: "echo $API_KEY" } },
        ], ...anthropic },
        { kind: "user", content: "carry on" },
        { kind: "assistant", content: [{ type: "tool_use", id: "call_c", name: "bash", input: {} }], ...anthropic, stopReason: "aborted" },
      ];
      const paired = pairToolResultsForProvider(history);
      expect(paired.slice(0, 4)).toEqual([
        history[0],
        { kind: "toolResult", toolUseId: "call_a", isError: true, content: [{ type: "text", text: "No result provided" }] },
        { kind: "toolResult", toolUseId: "call_b", isError: true, content: [{ type: "text", text: "No result provided" }] },
        history[1],
      ]);

      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0]).toEqual(["synthesized dangling tool results", { synthesized: 2, aborted: false }]);
      expect(warn.mock.calls[1]).toEqual(["synthesized dangling tool results", { synthesized: 1, aborted: true }]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a satisfied call passes through once without a diagnostic", () => {
    const warn = spyOn(Log.create({ service: "provider-tool-pairing" }), "warn").mockImplementation(() => {});
    try {
      const history: ConversationMessage[] = [
        { kind: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read", input: {} }], ...anthropic },
        { kind: "toolResult", toolUseId: "call_1", content: [{ type: "text", text: "ok" }] },
      ];
      expect(pairToolResultsForProvider(history)).toEqual(history);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
