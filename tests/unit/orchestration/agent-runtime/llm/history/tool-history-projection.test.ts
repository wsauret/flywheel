import { describe, expect, test } from "bun:test";

import { projectToolHistory } from "../../../../../../src/orchestration/agent-runtime/llm/history/tool-history-projection.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { toAnthropicMessagesRequest } from "../../../../../../src/orchestration/agent-runtime/llm/conversions/anthropic-messages.js";
import { toOpenAIResponsesRequestInput } from "../../../../../../src/orchestration/agent-runtime/llm/conversions/openai-responses.js";
import { chatCompletionsTarget, toChatCompletionsMessages } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/chat-completions/chat-completions-messages.js";
import { toGoogleGenerativeAiRequest } from "../../../../../../src/orchestration/agent-runtime/llm/conversions/google-generative-ai.js";

type AssistantMessage = Extract<ConversationMessage, { kind: "assistant" }>;
type ToolUseBlock = Extract<Exclude<AssistantMessage["content"], string>[number], { type: "tool_use" }>;

const result = (toolUseId: string, text: string): ConversationMessage => ({
  kind: "toolResult",
  toolUseId,
  content: [{ type: "text", text }],
});

function project(
  messages: readonly ConversationMessage[],
  activeRegistrationIds: ReadonlyMap<string, string>,
  legacy: ReadonlyMap<string, string> = new Map(),
) {
  return projectToolHistory({
    messages,
    activeRegistrationIds,
    historicalRegistrationId: (_message: AssistantMessage, block: ToolUseBlock) => legacy.get(block.name),
  });
}

describe("tool history projection", () => {
  test("preserves exact current registrations and provider-native metadata", () => {
    const messages: ConversationMessage[] = [{
      kind: "assistant",
      provider: "openai",
      model: "gpt-5",
      content: [{
        type: "tool_use",
        id: "same",
        name: "apply_patch",
        registrationId: "apply_patch",
        input: { input: "patch" },
        providerCallId: "call_same",
        providerItemId: "item_same",
      }],
    }, result("same", "done")];

    const projected = project(messages, new Map([["apply_patch", "apply_patch"]]));

    expect(projected.projection).toBeUndefined();
    expect(projected.messages).toEqual(messages);
  });

  test("lowers changed contracts while preserving parallel current calls and result content", () => {
    const messages: ConversationMessage[] = [{
      kind: "assistant",
      provider: "openai",
      model: "gpt-5",
      content: [
        { type: "text", text: "working" },
        { type: "tool_use", id: "old", name: "apply_patch", registrationId: "apply_patch", input: { input: "patch" } },
        { type: "tool_use", id: "current", name: "read", registrationId: "read", input: { path: "a.ts" }, providerCallId: "read-call" },
      ],
    }, result("old", "updated a.ts"), result("current", "file text")];

    const retained = { messages, loweredMessages: new WeakMap<ConversationMessage, ConversationMessage>(), historicalRegistrationId: () => undefined };
    const projected = projectToolHistory({ ...retained, activeRegistrationIds: new Map([["edit", "edit"], ["read", "read"]]) });
    const serialized = JSON.stringify(projected.messages);

    expect(projected.projection).toEqual({ loweredToolUseIds: ["old"] });
    expect(serialized).not.toContain("apply_patch");
    expect(serialized).not.toContain("patch\"");
    expect(serialized).toContain("updated a.ts");
    expect(projected.messages).toContainEqual(result("current", "file text"));
    expect(serialized).toContain("read-call");
    const switched = projectToolHistory({ ...retained, activeRegistrationIds: new Map([["apply_patch", "apply_patch"]]) });
    expect(switched.projection?.loweredToolUseIds).toEqual(["current"]);
    expect(switched.messages[0]).toMatchObject({ content: [{ type: "text" }, { type: "tool_use", id: "old" }, { type: "text" }] });
    expect(switched.messages[1]).toEqual(result("old", "updated a.ts"));
    expect(messages[0]).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ name: "apply_patch" })]) });
  });

  test("lowers a recorded call of the retired gpt-6-luna process registration under the native process", () => {
    const messages: ConversationMessage[] = [{
      kind: "assistant",
      content: [{ type: "tool_use", id: "process-1", name: "process", registrationId: "process.luna", input: { action: "wait", process_id: "bash-bg-1", wait_sec: 30 } }],
    }, result("process-1", "completed")];

    const projected = project(messages, new Map([["process", "process.native"]]));
    const serialized = JSON.stringify(projected.messages);

    expect(projected.projection).toEqual({ loweredToolUseIds: ["process-1"] });
    expect(serialized).not.toContain("process.luna");
    expect(serialized).not.toContain("wait_sec");
    expect(serialized).toContain("completed");
  });

  test("preserves legacy calls only when historical evidence resolves to the current registration", () => {
    const legacyCall = (name: string): ConversationMessage[] => [{
      kind: "assistant",
      content: [{ type: "tool_use", id: "legacy", name, input: { command: "pwd" } }],
    }, result("legacy", "/project")];
    const historical = new Map([["bash", "bash"], ["exec", "exec"]]);

    expect(project(legacyCall("bash"), new Map([["bash", "bash"]]), historical).projection).toBeUndefined();
    expect(project(legacyCall("exec"), new Map([["bash", "bash"]]), historical).projection)
      .toEqual({ loweredToolUseIds: ["legacy"] });
  });

  test("keeps parallel result links without leaking retired or unresolved legacy calls", () => {
    const messages: ConversationMessage[] = [{
      kind: "assistant",
      content: [
        { type: "tool_use", id: "operation-a", name: "exec", registrationId: "exec", input: { command: "first" } },
        { type: "tool_use", id: "operation-b", name: "retired_tool", input: { value: "obsolete" } },
      ],
    }, result("operation-a", "first result"), result("operation-b", "second result")];

    const projected = project(messages, new Map([["bash", "bash"]]));
    const serialized = JSON.stringify(projected.messages);

    expect(projected.projection).toEqual({ loweredToolUseIds: ["operation-a", "operation-b"] });
    expect(projected.messages.slice(1)).toMatchObject([
      { kind: "user", content: [{ text: expect.stringContaining("operation-a") }, { text: "first result" }] },
      { kind: "user", content: [{ text: expect.stringContaining("operation-b") }, { text: "second result" }] },
    ]);
    expect(serialized.match(/operation-a/g)).toHaveLength(2);
    expect(serialized.match(/operation-b/g)).toHaveLength(2);
    expect(serialized).not.toContain("retired_tool");
    expect(serialized).not.toContain("obsolete");
    expect(serialized).not.toContain("\"exec\"");
    expect(serialized).not.toContain("\"command\"");
  });

  test("gives every provider converter neutral history", () => {
    const messages: ConversationMessage[] = [{
      kind: "assistant",
      content: [{ type: "tool_use", id: "old", name: "exec", registrationId: "exec", input: { command: "pwd" } }],
    }, result("old", "/project")];
    const projected = project(messages, new Map([["bash", "bash"]])).messages;
    const wires = [
      toAnthropicMessagesRequest({ sharedHost: false, accessProvider: "anthropic_api", provider: "anthropic", api: "anthropic-messages", model: "claude" }, projected),
      toOpenAIResponsesRequestInput({ sharedHost: false, accessProvider: "openai_api", provider: "openai", api: "openai-responses", model: "gpt-5" }, projected).input,
      toChatCompletionsMessages(projected, true, chatCompletionsTarget("openrouter", "test-model")),
      toGoogleGenerativeAiRequest({ accessProvider: "google_api", provider: "google", model: "gemini", supportsImages: true }, projected),
    ];

    for (const wire of wires) {
      expect(JSON.stringify(wire)).not.toContain("\"exec\"");
      expect(JSON.stringify(wire).match(/old/g)).toHaveLength(2);
      expect(JSON.stringify(wire)).toContain("/project");
    }
  });
});
