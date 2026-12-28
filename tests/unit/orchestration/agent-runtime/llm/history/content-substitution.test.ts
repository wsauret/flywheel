import { describe, expect, test } from "bun:test";

import { applyContentSubstitutions } from "../../../../../../src/infra/providers/llm/content-substitution.js";
import { planRefusalSubstitution } from "../../../../../../src/orchestration/agent-runtime/llm/history/content-substitution.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";

const WITHHOLD_NOTE = "The provider refused the image of read call-1, so it is withheld.";
const REMOVE_NOTE = "The provider refused the calls call-2 and call-3, so they are removed.";

const image = { type: "image" as const, mediaType: "image/png", data: "aGVsbG8=" };

describe("applyContentSubstitutions", () => {
  test("a withhold replaces exactly that part with the decision's note", () => {
    const result: ConversationMessage = { kind: "toolResult", toolUseId: "call-1", content: [{ type: "text", text: "before" }, image, { type: "text", text: "after" }] };
    const messages: ConversationMessage[] = [
      { kind: "user", content: "look" },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: { path: "a.png" } }] },
      result,
      { kind: "system", content: WITHHOLD_NOTE, contentRepair: { kind: "withhold", toolUseId: "call-1", partIndex: 1, partKind: "image" } },
    ];
    const stored = structuredClone(result);

    const substituted = applyContentSubstitutions(messages);

    expect(substituted).toHaveLength(4);
    expect(substituted[2]).toEqual({ kind: "toolResult", toolUseId: "call-1", content: [{ type: "text", text: "before" }, { type: "text", text: WITHHOLD_NOTE }, { type: "text", text: "after" }] });
    expect(result).toEqual(stored);
    expect(substituted[3]).toBe(messages[3]!);
  });

  test("a withhold whose part is absent or of another kind changes nothing", () => {
    const messages: ConversationMessage[] = [
      { kind: "toolResult", toolUseId: "call-1", content: [image] },
      { kind: "system", content: WITHHOLD_NOTE, contentRepair: { kind: "withhold", toolUseId: "call-1", partIndex: 0, partKind: "text" } },
      { kind: "system", content: WITHHOLD_NOTE, contentRepair: { kind: "withhold", toolUseId: "call-1", partIndex: 4, partKind: "image" } },
    ];

    const substituted = applyContentSubstitutions(messages);

    expect(substituted[0]).toBe(messages[0]!);
  });

  test("a remove drops the calls and results, drops an emptied assistant message, and places the note as a system-origin user message", () => {
    const messages: ConversationMessage[] = [
      { kind: "user", content: "work" },
      { kind: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "call-2", name: "read", input: {} }, { type: "tool_use", id: "call-4", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-2", content: [{ type: "text", text: "refused" }] },
      { kind: "toolResult", toolUseId: "call-4", content: [{ type: "text", text: "kept" }] },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-3", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-3", content: [{ type: "text", text: "refused too" }] },
      { kind: "system", content: REMOVE_NOTE, contentRepair: { kind: "remove", toolUseIds: ["call-2", "call-3"] } },
      { kind: "assistant", content: "continuing" },
    ];

    const substituted = applyContentSubstitutions(messages);

    expect(substituted).toEqual([
      { kind: "user", content: "work" },
      { kind: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "call-4", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-4", content: [{ type: "text", text: "kept" }] },
      { kind: "user", origin: "system", content: REMOVE_NOTE },
      { kind: "assistant", content: "continuing" },
    ]);
  });

  test("every message the decisions do not touch keeps its object identity", () => {
    const messages: ConversationMessage[] = [
      { kind: "user", content: "work" },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-1", content: [image] },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-2", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-2", content: [{ type: "text", text: "refused" }] },
      { kind: "assistant", content: [{ type: "tool_use", id: "call-5", name: "read", input: {} }] },
      { kind: "toolResult", toolUseId: "call-5", content: [{ type: "text", text: "untouched" }] },
      { kind: "system", content: WITHHOLD_NOTE, contentRepair: { kind: "withhold", toolUseId: "call-1", partIndex: 0, partKind: "image" } },
      { kind: "system", content: REMOVE_NOTE, contentRepair: { kind: "remove", toolUseIds: ["call-2"] } },
      { kind: "user", content: "next" },
    ];

    const substituted = applyContentSubstitutions(messages);

    const untouched = [0, 1, 5, 6, 7, 9].map((index) => messages[index]!);
    for (const message of untouched) expect(substituted).toContain(message);
    expect(substituted).toHaveLength(8);
    expect(substituted.filter((message) => !untouched.includes(message))).toEqual([
      { kind: "toolResult", toolUseId: "call-1", content: [{ type: "text", text: WITHHOLD_NOTE }] },
      { kind: "user", origin: "system", content: REMOVE_NOTE },
    ]);
  });

  test("history without decisions returns the input array itself", () => {
    const messages: ConversationMessage[] = [
      { kind: "user", content: "work" },
      { kind: "system", content: "an ordinary notice" },
      { kind: "assistant", content: "done" },
    ];

    expect(applyContentSubstitutions(messages)).toBe(messages);
  });
});

describe("planRefusalSubstitution", () => {
  const reason = "Could not process image";

  test("a withhold note identifies the part and tool without raw arguments or provider wording", () => {
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: { path: "a.png" } }] },
      { kind: "toolResult", toolUseId: "call-1", content: [image] },
    ];

    const decision = planRefusalSubstitution(history, { reason, part: { toolUseId: "call-1", partIndex: 0, kind: "image" } }, "anthropic_api");
    expect(decision).toMatchObject({
      contentRepair: { kind: "withhold", toolUseId: "call-1", partIndex: 0, partKind: "image" },
    });
    expect(decision?.content).toContain("image");
    expect(decision?.content).toContain("read");
    expect(decision?.content).not.toContain("a.png");
    expect(decision?.content).not.toContain(reason);
  });

  test("a remove note joins every removed call, and a removal before the newest assistant message does not block it", () => {
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }] },
      { kind: "system", content: REMOVE_NOTE, contentRepair: { kind: "remove", toolUseIds: ["call-1"] } },
      { kind: "assistant", content: [{ type: "text", text: "trying others" }, { type: "tool_use", id: "call-2", name: "read", input: { path: "b.png" } }, { type: "tool_use", id: "call-3", name: "bash", input: { command: "ls" } }] },
      { kind: "toolResult", toolUseId: "call-2", content: [image] },
      { kind: "toolResult", toolUseId: "call-3", content: [{ type: "text", text: "b.png" }] },
    ];

    const decision = planRefusalSubstitution(history, { reason }, "anthropic_api");
    expect(decision).toMatchObject({
      contentRepair: { kind: "remove", toolUseIds: ["call-2", "call-3"] },
    });
    expect(decision?.content).toContain("read");
    expect(decision?.content).toContain("bash");
    expect(decision?.content).toContain("Do not repeat");
    expect(decision?.content).not.toContain("b.png");
    expect(decision?.content).not.toContain(reason);
  });
});
