import { describe, expect, test } from "bun:test";
import { buildSystemPrompt, buildSystemPromptParts, joinSystemPromptParts } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { renderSystemPrompt, stableSystemPrompt, SYSTEM_PROMPT_SEPARATOR } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { withSessionNotes } from "../../context/_loop-fixtures.js";
import { chatCompletionsRequestBody } from "../../llm/_wire-fixtures.js";
import { toAnthropicMessagesRequest } from "../../../../../../src/orchestration/agent-runtime/llm/conversions/anthropic-messages.js";
import type { StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import type { ModelInfo } from "../../../../../../src/infra/providers/llm/models/models.js";
import { prepareOpenAIResponsesRequest } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-responses.js";
import type { AgentPurpose } from "../../../../../../src/orchestration/agent-runtime/types.js";
import { promptOptions, type ToolPromptFields } from "../../../../../helpers/prompt-capabilities.js";
import { loadEngineeringDoctrine, loadSystemPrompt } from "../../../../../../src/infra/definitions/agent-assets/system-prompt.js";
import { fileTemporaryDirectory, testDirectories } from "../../../../../helpers/directories.js";

const realm = testDirectories(fileTemporaryDirectory("system-prompt-tiers-"));
const SESSION_DIR = "/realm/.flywheel/sessions/abc123def456/scratch";

function spec(name: string, opts: Partial<ToolPromptFields> = {}): ToolPromptFields {
  return { action: "ui_meta", description: `${name} tool`, ...opts, name };
}

const noteTools = [...withSessionNotes().tools.values()];
const tools: ToolPromptFields[] = [
  spec("bash", { action: "shell_exec" }),
  spec("ask_user"),
  spec("recall"),
  spec("subagent"),
  ...noteTools,
];

const chatOptions = {
  corePrompt: "CORE",
  engineeringDoctrine: "DOCTRINE",
  agentsMd: "AGENTS",
  tools,
  scratchDir: SESSION_DIR,
  checkpointAvailable: true,
  promptKind: "chat" as const,
  chatHost: { communication: true as const },
  moduleFragments: [{ id: "learning-memory", text: "# Durable Memory\n\nremembered" }],
  envBlock: "<env>cwd</env>",
};

describe("system prompt cache tiers", () => {
  test("orders chat tiers and shares only the stable prefix across scratch directories", () => {
    const parts = buildSystemPromptParts(promptOptions(chatOptions));
    const order = ["stable", "session", "conversation"];
    expect(parts.map((part) => order.indexOf(part.tier))).toEqual(parts.map((part) => order.indexOf(part.tier)).toSorted());
    expect(parts.filter((part) => part.tier === "session").map((part) => part.label)).toEqual([
      "scratchpad", "learning-memory", "env",
    ]);
    expect(parts.filter((part) => part.tier === "conversation").map((part) => part.label)).toEqual(["session checkpoint"]);
    expect(parts.find((part) => part.label === "AGENTS.md instructions")?.tier).toBe("stable");

    const other = { ...chatOptions, scratchDir: "/realm/.flywheel/sessions/ffff0000/scratch" };
    const otherTools = [...withSessionNotes().tools.values()];
    const first = joinSystemPromptParts(parts);
    expect(first.stable).not.toContain("abc123def456");
    expect(first.session).toContain(SESSION_DIR);
    expect(first.conversation).toContain("with the checkpoint tools");
    expect(first.conversation).not.toContain(SESSION_DIR);
    const second = buildSystemPrompt(promptOptions({ ...other, tools: [spec("bash", { action: "shell_exec" }), spec("ask_user"), spec("recall"), spec("subagent"), ...otherTools] }));
    expect(second.stable).toBe(first.stable);
    expect(second.session).not.toBe(first.session);
  });

  test("workflow-agent private identity and paths follow all shared request context", () => {
    // The bundled assets carry capability markers, which render from the tree check alone.
    const options = {
      ...chatOptions,
      corePrompt: loadSystemPrompt(realm),
      engineeringDoctrine: loadEngineeringDoctrine(realm),
      chatHost: undefined,
      promptKind: "workflow-agent" as const,
      purpose: { kind: "workflow-agent", workflowAttemptId: "attempt-a", briefScope: { briefId: "review" } } satisfies AgentPurpose,
      tools: [...tools, spec("message_session"), spec("list_sessions")],
      sessionIdentity: { sessionId: "agent-a", rootSessionId: "chat", conversationId: "conversation-a", kind: "workflow-agent" as const, workflowMembership: { kind: "attempt" as const, workflowId: "run-a", attemptId: "attempt-a" }, parent: { sessionId: "chat", name: "Parent" } },
    };
    const parts = buildSystemPromptParts(promptOptions(options));
    const first = joinSystemPromptParts(parts);
    const second = buildSystemPrompt(promptOptions({
      ...options,
      scratchDir: "/realm/agent-b/scratch",
      sessionIdentity: { ...options.sessionIdentity, sessionId: "agent-b" },
    }));
    expect(second.stable).toBe(first.stable);
    expect(second.session).toBe(first.session);
    expect(second.conversation).not.toBe(first.conversation);
    expect(first.session).toBe(["# Durable Memory\n\nremembered", "<env>cwd</env>"].join(SYSTEM_PROMPT_SEPARATOR));
    expect(first.conversation).toContain(SESSION_DIR);
    expect(first.conversation).toContain("with the checkpoint tools");
    expect(first.conversation).toContain("agent-a");
    const order = ["stable", "session", "conversation"];
    expect(parts.map((part) => order.indexOf(part.tier))).toEqual(parts.map((part) => order.indexOf(part.tier)).toSorted());
    expect(parts.filter((part) => part.tier === "conversation").map((part) => part.label)).toEqual(["scratchpad", "session identity", "session checkpoint"]);
  });

  test("a subagent keeps private context in the session tier even when rendered as a workflow agent", () => {
    const parts = buildSystemPromptParts(promptOptions({
      ...chatOptions,
      promptKind: "workflow-agent",
      chatHost: undefined,
      purpose: { kind: "subagent", renderAs: "workflow-agent", parentToolUseId: "dispatch" },
      tools: [...tools, spec("message_session"), spec("list_sessions")],
      sessionIdentity: { sessionId: "child", rootSessionId: "chat", conversationId: "child-conversation", kind: "subagent" as const, parent: { sessionId: "chat", name: "Parent" } },
    }));
    expect(parts.filter((part) => part.tier === "session").map((part) => part.label)).toEqual(["scratchpad", "session identity", "learning-memory", "env"]);
    expect(parts.filter((part) => part.tier === "conversation").map((part) => part.label)).toEqual(["session checkpoint"]);
  });

  test.each([
    { purpose: { kind: "interactive-chat" }, role: "root" },
    { purpose: { kind: "unattended-chat" }, role: "root" },
    { purpose: { kind: "subagent", renderAs: "chat", parentToolUseId: "dispatch" }, role: "child" },
    { purpose: { kind: "workflow-agent", workflowAttemptId: "attempt-a", briefScope: { briefId: "review" } }, role: "child" },
    { purpose: { kind: "workflow-follow-up" }, role: "child" },
  ] satisfies { purpose: AgentPurpose; role: "root" | "child" }[])("purpose $purpose.kind renders the $role checkpoint guidance", ({ purpose, role }) => {
    const guidance = buildSystemPromptParts(promptOptions({ ...chatOptions, purpose })).find((part) => part.label === "session checkpoint")?.text ?? "";
    expect(guidance).toContain("only in the save round that the runtime asks for before a compaction, not while you work");
    expect(guidance).not.toContain("incrementally");
    expect(guidance.includes('Keep a clearly labeled "Design intent" section')).toBe(role === "root");
    expect(guidance.includes("Your own checkpoint starts empty")).toBe(role === "child");
  });

  test("rendering joins the non-empty tiers in order with the part separator", () => {
    expect(renderSystemPrompt({ stable: "a", session: "b", conversation: "c" })).toBe(`a${SYSTEM_PROMPT_SEPARATOR}b${SYSTEM_PROMPT_SEPARATOR}c`);
    expect(renderSystemPrompt(stableSystemPrompt("only"))).toBe("only");
    expect(renderSystemPrompt({ stable: "", session: "tail", conversation: "" })).toBe("tail");
  });
});

describe("providers without cache breakpoints receive the tiers joined in order", () => {
  const tiers = { stable: "STABLE", session: "SESSION", conversation: "" };
  const joined = `STABLE${SYSTEM_PROMPT_SEPARATOR}SESSION`;
  const options: StreamOptions = { messages: [{ kind: "user", content: "hi", origin: "human" }], tools: [], systemPrompt: tiers, cacheRetention: "none" };
  const info: ModelInfo = {
    provider: "openai", family: "openai", id: "gpt-test", name: "GPT Test", reasoning: false, toolCall: true, attachment: false, temperature: true, openWeights: false,
    cost: { input: 0, output: 0 }, pricing: { status: "unavailable", reason: "missing-rate-card" }, modalities: { input: ["text"], output: ["text"] }, contextLimit: 20_000, outputLimit: 4_000,
  };

  test("chat completions prepends one system message with the joined text", async () => {
    const body = await chatCompletionsRequestBody({ accessProvider: "openai_api", model: "gpt-test", info, options });
    expect(body.messages).toEqual([{ role: "system", content: joined }, expect.objectContaining({ role: "user" })]);
  });

  test("a Responses request records the joined text", () => {
    expect(prepareOpenAIResponsesRequest({ accessProvider: "chatgpt", model: "gpt-test", info, isChatGPT: true, options }).systemPrompt).toBe(joined);
  });
});

describe("anthropic system blocks", () => {
  const base = { accessProvider: "anthropic_api" as const, provider: "anthropic" as const, api: "anthropic-messages" as const, model: "claude" };
  const history: ConversationMessage[] = [{ kind: "user", content: "hi", origin: "human" }];

  test("each non-empty tier becomes one text block, and the stable and session blocks each end a cache breakpoint", () => {
    const request = toAnthropicMessagesRequest({ sharedHost: false, ...base, systemPrompt: { stable: "STABLE", session: "SESSION", conversation: "CONVERSATION" }, cacheRetention: "1h" }, history);
    expect(request.system).toEqual([
      { type: "text", text: "STABLE", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "SESSION", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "CONVERSATION" },
    ]);
  });

  test("an empty session tier yields a single block, and disabled caching yields no markers", () => {
    expect(toAnthropicMessagesRequest({ sharedHost: false, ...base, systemPrompt: stableSystemPrompt("STABLE"), cacheRetention: "5m" }, history).system)
      .toEqual([{ type: "text", text: "STABLE", cache_control: { type: "ephemeral" } }]);
    expect(toAnthropicMessagesRequest({ sharedHost: false, ...base, systemPrompt: { stable: "S", session: "T", conversation: "" }, cacheRetention: "none" }, history).system)
      .toEqual([{ type: "text", text: "S" }, { type: "text", text: "T" }]);
    expect(toAnthropicMessagesRequest({ sharedHost: false, ...base, systemPrompt: stableSystemPrompt(""), cacheRetention: "5m" }, history).system).toBeUndefined();
  });
});
