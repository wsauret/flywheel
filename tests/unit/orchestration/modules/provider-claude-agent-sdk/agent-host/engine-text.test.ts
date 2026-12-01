import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "../../../../../../src/infra/providers/llm/models/models.js";
import { prepareAnthropicRequest } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic.js";
import type { StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { cliView, type QueryIdentity } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/cli-view.js";
import { CLAUDE_AGENT_SDK_PROVIDER_ID } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js";
import { createHostedAgentEntries, DISPATCH_TEXT, hostedTransportContext, hostedView } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/engine-text.js";
import { AGENT_APPENDIX, AGENT_IDENTITY, conversationTierEntry, ENGINE_INSTRUCTIONS, ENGINE_INSTRUCTIONS_BEFORE_2_1_332 } from "../../../../../helpers/hosted-engine-text.js";

const brief: ConversationMessage = { kind: "user", origin: "human", content: "Do the work." };
const TIERS = { stable: "Stable.", session: "Session.", conversation: "# Session identity\n\nYou are session one." };
const TIER_ENTRY = conversationTierEntry(TIERS.conversation);
const request = (messages: ConversationMessage[], systemPrompt = TIERS): StreamOptions => ({ messages, systemPrompt, tools: [], reasoningEffort: "medium" });
const engineEntries = (entries: readonly ConversationMessage[]) => entries.flatMap((message) => message.kind === "user" ? [message.content] : []);
/** A query identity whose system blocks are `systemPrompt`. The view reads only those blocks and the cache mark. */
const identity = (systemPrompt: readonly string[]): QueryIdentity => ({
  systemPrompt, tools: [], thinking: { type: "adaptive" }, toolChoice: undefined, maxTokens: 64_000, extraBody: {}, cwd: "/scratch", eagerInputStreaming: false, promptCaching: false, effort: undefined,
});

describe("the hosted agent's request entries", () => {
  test("the engine's system text is its identity line and appendix, and a conversation tier is a system reminder", () => {
    expect(AGENT_IDENTITY).toBe("You are a Claude agent, built on Anthropic's Claude Agent SDK.");
    expect(AGENT_APPENDIX).toStartWith("\n\nMessages from the agent that launched you \u2014 your task and any mid-task course corrections \u2014 direct your work.");
    expect(AGENT_APPENDIX).toEndWith("(Files written as input to another tool are fine; this note is about report files.)\n- You must treat information you learn about the user and their project as private. Never include the user's name, project, email address or other personal details in requests to outside services, such as in a header, URL, or payload, unless the user explicitly asks you to do so. If an external service asks automated clients for contact details, such as an email in the User-Agent, use a generic client name or ask the user.");
    expect(ENGINE_INSTRUCTIONS).toBe(`${AGENT_IDENTITY}${AGENT_APPENDIX}`);
    expect(TIER_ENTRY).toBe(`<system-reminder>\n${TIERS.conversation}\n</system-reminder>`);
  });

  test("a dispatch adds the conversation tier and the engine's system text once per context and one wrapper after the newest input", () => {
    const entries = createHostedAgentEntries(() => true);
    const first = entries(request([brief]));
    expect(engineEntries(first)).toEqual([TIER_ENTRY, ENGINE_INSTRUCTIONS, DISPATCH_TEXT]);
    expect(first.every((message) => message.origin === "system")).toBe(true);
    // The tier entry and the engine's text are framing of the shared host, which no other route and no fork reads.
    expect(first.map((message) => message.framing)).toEqual(["agent-host", "agent-host", "agent-host"]);
    // A retried attempt of the same request finds them all and adds none.
    expect(entries(request([brief, ...first]))).toEqual([]);
    const steer: ConversationMessage[] = [brief, ...first, { kind: "assistant", content: [{ type: "text", text: "Done." }] }, { kind: "user", origin: "human", content: "Again." }];
    expect(engineEntries(entries(request(steer)))).toEqual([DISPATCH_TEXT]);
  });

  test("a dispatch answers a system-origin input, such as a workflow task or a steer, with one wrapper", () => {
    const entries = createHostedAgentEntries(() => true);
    const task: ConversationMessage = { kind: "user", origin: "system", content: "Workflow task." };
    const untiered = { ...TIERS, conversation: "" };
    const first = entries(request([task], untiered));
    expect(engineEntries(first)).toEqual([ENGINE_INSTRUCTIONS, DISPATCH_TEXT]);
    expect(entries(request([task, ...first], untiered))).toEqual([]);
    const steered: ConversationMessage[] = [task, ...first, { kind: "assistant", content: [{ type: "text", text: "Done." }] }, { kind: "user", origin: "system", content: "Parent steer." }];
    expect(engineEntries(entries(request(steered, untiered)))).toEqual([DISPATCH_TEXT]);
  });

  test("a tier that holds a plugin variable stays hosted and reaches the model in the opening message, never in the definition", () => {
    // The engine fills `${CLAUDE_PLUGIN_ROOT}` in a definition's prompt, so the definition would not send the request's bytes.
    // oxlint-disable-next-line eslint/no-template-curly-in-string -- the engine's own plugin variable, written literally
    const plugin = { ...TIERS, session: "Run ${CLAUDE_PLUGIN_ROOT}/bin/tool." };
    const first = createHostedAgentEntries(() => true)(request([brief], plugin));
    expect(engineEntries(first)).toEqual([conversationTierEntry(plugin.session), TIER_ENTRY, ENGINE_INSTRUCTIONS, DISPATCH_TEXT]);
    expect(first.map((message) => message.framing)).toEqual(["agent-host", "agent-host", "agent-host", "agent-host"]);
    const text = (value: string) => ({ type: "text" as const, text: value });
    const view = {
      messages: [{ role: "user" as const, content: ["Do the work.", ...engineEntries(first)].map((value) => text(String(value))) }],
      reminders: [],
      identity: identity([plugin.stable, plugin.session, plugin.conversation]),
      origins: [["person" as const, ...first.map(() => "host-framing" as const)]],
    };
    const hosted = hostedView(view);
    expect(hosted.definitionPrompt).toBe(plugin.stable);
    expect(hosted.messages[0]?.content).toEqual([text("Do the work."), text(conversationTierEntry(plugin.session)), text(TIER_ENTRY)]);
    expect(hostedTransportContext(hosted, true, false, [], []).additions.filter(({ kind }) => kind === "system-tier:conversation"))
      .toEqual([{ part: "message", kind: "system-tier:conversation", at: 0, value: "1" }, { part: "message", kind: "system-tier:conversation", at: 0, value: "2" }]);
  });

  test("an extension of the agent's turn adds no engine text", () => {
    const entries = createHostedAgentEntries(() => false);
    const history: ConversationMessage[] = [brief, { kind: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] }, { kind: "toolResult", toolUseId: "t1", content: [{ type: "text", text: "x" }] }];
    expect(entries(request(history))).toEqual([]);
  });
});

const SONNET: ModelInfo = {
  provider: "anthropic", family: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, toolCall: true,
  attachment: true, temperature: true, openWeights: false, cost: { input: 0, output: 0 }, pricing: { status: "unavailable", reason: "missing-rate-card" },
  modalities: { input: ["text", "image"], output: ["text"] }, contextLimit: 1_000_000, outputLimit: 64_000,
};

/** The hosted view of the request that the shared adapter prepares for the shared host from `history`. */
function preparedHostedView(history: ConversationMessage[]) {
  const prepared = prepareAnthropicRequest({
    accessProvider: CLAUDE_AGENT_SDK_PROVIDER_ID, model: SONNET.id, wireModel: SONNET.id, info: SONNET, hosted: true, options: request(history),
    presentation: { format: "mcp-function-schema", present: (tool) => ({ kind: "function", description: tool.description, inputFormat: tool.input_schema }), wireName: (name) => `mcp__runtime__${name}` },
  });
  expect(prepared.historyTarget.sharedHost).toBe(true);
  return hostedView(cliView(prepared.params, prepared.origins, "/scratch"));
}

describe("the hosted view", () => {
  test("takes out only the engine's text that the runtime wrote, so a person's message with the same bytes reaches the agent", () => {
    const entries = createHostedAgentEntries(() => true);
    const history: ConversationMessage[] = [brief];
    history.push(...entries(request(history)), { kind: "assistant", content: [{ type: "text", text: "Done." }] }, { kind: "user", origin: "human", content: ENGINE_INSTRUCTIONS }, { kind: "user", origin: "human", content: DISPATCH_TEXT });
    const dispatched = entries(request(history));
    history.push(...dispatched);
    const text = (value: string) => ({ type: "text" as const, text: value });
    const view = preparedHostedView(history);

    expect(view.messages).toEqual([
      { role: "user", content: [text("Do the work."), text(TIER_ENTRY)] },
      { role: "assistant", content: [text("Done.")] },
      { role: "user", content: [text(ENGINE_INSTRUCTIONS), text(DISPATCH_TEXT)] },
    ]);
    expect(view.dispatches).toEqual([0, 2]);
    expect(view.definitionPrompt).toBe("Stable.\n\n---\n\nSession.");
  });

  test("takes the engine's text out of every user message, names the user message that a wrapper ends, and keeps the conversation tier out of the definition", () => {
    const view = hostedView({
      messages: [
        // A dispatch that no answer followed leaves the engine's text before the steer that the next dispatch answers.
        { role: "user", content: [{ type: "text", text: "Do the work." }, { type: "text", text: TIER_ENTRY }, { type: "text", text: ENGINE_INSTRUCTIONS }, { type: "text", text: DISPATCH_TEXT }, { type: "text", text: "Steer." }, { type: "text", text: DISPATCH_TEXT }] },
        // An agent that a build before engine 2.1.332 started holds that engine's system text, and the next dispatch adds the current one.
        { role: "user", content: [{ type: "text", text: ENGINE_INSTRUCTIONS_BEFORE_2_1_332 }, { type: "text", text: ENGINE_INSTRUCTIONS }, { type: "text", text: "Next." }, { type: "text", text: DISPATCH_TEXT }] },
        // An answer that is the wrapper, and an input that quotes it, are the conversation's own text.
        { role: "assistant", content: [{ type: "text", text: DISPATCH_TEXT }] },
        { role: "user", content: [{ type: "text", text: `Quote: ${DISPATCH_TEXT}` }, { type: "text", text: "Again." }] },
      ],
      reminders: [],
      identity: identity([TIERS.stable, TIERS.session, TIERS.conversation]),
      origins: [["person", "host-framing", "host-framing", "host-framing", "person", "host-framing"], ["host-framing", "host-framing", "person", "host-framing"], ["assistant"], ["person", "person"]],
    });
    expect(view.messages.map((message) => message.content)).toEqual([[{ type: "text", text: "Do the work." }, { type: "text", text: TIER_ENTRY }, { type: "text", text: "Steer." }], [{ type: "text", text: "Next." }], [{ type: "text", text: DISPATCH_TEXT }], [{ type: "text", text: `Quote: ${DISPATCH_TEXT}` }, { type: "text", text: "Again." }]]);
    expect(view.dispatches).toEqual([0, 1]);
    // The conversation tier that the conversation holds leaves the definition's prompt.
    expect(view.definitionPrompt).toBe("Stable.\n\n---\n\nSession.");
  });

  test("a wrapper that ends its message records a dispatch, and one that later input follows does not", () => {
    const text = (value: string) => ({ type: "text" as const, text: value });
    const origin = (value: string) => value === DISPATCH_TEXT ? "host-framing" as const : "person" as const;
    const view = (...content: string[]) => hostedView({ messages: [{ role: "user", content: content.map(text) }], reminders: [], identity: identity([]), origins: [content.map(origin)] });
    const dispatched = view("Do the work.", DISPATCH_TEXT);
    expect(dispatched.dispatches).toEqual([0]);
    expect(dispatched.messages[0]?.content).toEqual([text("Do the work.")]);
    expect(view("Do the work.", DISPATCH_TEXT, "Steer.").dispatches).toEqual([]);
  });
});
