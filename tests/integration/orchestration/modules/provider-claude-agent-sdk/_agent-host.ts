/**
 * The agent loop and the scripted dispatcher of the shared agent host tests: a fake host's requests read as the
 * dispatcher's and the agents' own, and one agent loop that drives a staged client as the production loop does.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TOKEN_LOGIN_VARIABLE } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js";
import type { StreamOptions, ToolDef } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { applyContentSubstitutions } from "../../../../../src/infra/providers/llm/content-substitution.js";
import { projectToolHistory } from "../../../../../src/orchestration/agent-runtime/llm/history/tool-history-projection.js";
import type { SystemPromptTiers } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { assistantMessage, withSdkClient, type StagedSdkClient, type StreamResult } from "./_claude-sdk-client.js";
import { declaredTools, FAKE_ACCOUNT, type FakeReply, type RecordedRequest } from "./_fake-host.js";
import { SHELL_CAPABILITIES } from "../../../../helpers/prompt-capabilities.js";
import { environmentFacts, type HostEnvironment } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js";

export const LOOKUP = { name: "lookup", description: "Looks a key up.", input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } };
export const SYSTEM = { stable: "You are a careful worker.", session: "Session tail.", conversation: "" };
export const TREE = "tree-root-session";

export type WireBlock = { readonly type: string; readonly text?: string; readonly tool_use_id?: string; readonly is_error?: boolean; readonly content?: unknown };
type WireMessage = { readonly role: string; readonly content: string | readonly WireBlock[] };

export function wireMessages(request: RecordedRequest): readonly WireMessage[] {
  const messages = request.body["messages"];
  return Array.isArray(messages) ? messages : [];
}

/** Each block of a request's messages with its role, without cache marks, as a prompt cache compares them. The engine
 *  writes a message of one text as a string once its cache mark moved on. */
export function cachedBlocks(request: RecordedRequest): string[] {
  return wireMessages(request).flatMap(({ role, content }) => (typeof content === "string" ? [{ type: "text", text: content }] : content)
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: each JSON value that JSON.stringify visits
    .map((block) => JSON.stringify([role, block], (key, value: unknown) => key === "cache_control" ? undefined : value)));
}

/** Each line of a request that states a model in the engine's words. */
export function modelLines(request: RecordedRequest): string[] {
  return wireMessages(request).flatMap(({ content }) => typeof content === "string" ? [content] : content.flatMap(({ text }) => text ?? []))
    .flatMap((text) => text.match(/^You are powered by the model .*$/gmu) ?? []);
}

/** The text blocks of the newest user message of a request. */
export function lastUserTexts(request: RecordedRequest): readonly string[] {
  const last = wireMessages(request).findLast((message) => message.role === "user");
  if (last === undefined) return [];
  return typeof last.content === "string" ? [last.content] : last.content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []);
}

/** The text of each system block of a request. */
export function systemTexts(request: RecordedRequest): readonly string[] {
  const blocks = request.body["system"];
  return Array.isArray(blocks) ? blocks.flatMap((block: { readonly text?: unknown }) => typeof block.text === "string" ? [block.text] : []) : [];
}

/** The text of a canonical message, or nothing for a message of blocks. */
export const textOf = (message: ConversationMessage): string | undefined => message.kind === "user" && typeof message.content === "string" ? message.content : undefined;

export const isDispatcher = (request: RecordedRequest) => declaredTools(request.body).includes("SendMessage");

/** Whether a request ends with the results of its model's tool calls. A kept dispatcher frame whose turn failed ends with
 *  results too, and the engine sends the next frame's text after them in one user message, which answers no call. */
export function answersResults(request: RecordedRequest): boolean {
  const last = wireMessages(request).findLast((message) => message.role === "user");
  return last !== undefined && typeof last.content !== "string" && last.content.at(-1)?.type === "tool_result";
}

/** The dispatcher's answers: one SendMessage per agent id that its frame names, then a short reply. Each agent's
 *  answers come from `agent`. */
export function hostScript(agent: (request: RecordedRequest, index: number) => FakeReply) {
  return (request: RecordedRequest, index: number): FakeReply => {
    if (!isDispatcher(request)) return agent(request, index);
    if (answersResults(request)) return { blocks: [{ text: "Sent" }] };
    const ids = lastUserTexts(request).join("\n").match(/\ba[0-9a-f]{16}\b/gu) ?? [];
    return { blocks: ids.map((to) => ({ tool: "SendMessage", input: { to, message: "Continue." } })) };
  };
}

/** An agent's answers: a lookup first, then the answer after its result. */
export const lookupThenAnswer = (request: RecordedRequest): FakeReply => {
  const last = wireMessages(request).findLast((message) => message.role === "user");
  const hasResult = last !== undefined && typeof last.content !== "string" && last.content.some((block) => block.type === "tool_result");
  return hasResult ? { blocks: [{ thinking: "I have the value." }, { text: "The value is ready." }] } : { blocks: [{ thinking: "I need the value." }, { tool: "lookup", input: { key: "k" } }] };
};

/** The request's view of history as the production preparation makes it
 *  (`createActiveRequestContext`): content repairs, then the projection of each tool call whose contract the request
 *  does not declare into neutral context. Each tool here has one contract, named by its tool name, so a call stays
 *  native exactly when the request declares its tool. */
function projected(messages: readonly ConversationMessage[], tools: readonly ToolDef[]): ConversationMessage[] {
  const registration = (name: string) => `registration:${name}`;
  return projectToolHistory({
    messages: applyContentSubstitutions(messages),
    activeRegistrationIds: new Map(tools.map(({ name }) => [name, registration(name)])),
    historicalRegistrationId: (_message, block) => registration(block.name),
  }).messages;
}

/** One agent loop over a staged client: history, the client's appends and request entries before each request, and
 *  the stored answers.
 *  `tools` are the tools of its next request. `facts` reads the facts of the agent's environment for each request. */
export function agentLoop(client: StagedSdkClient, projectRoot: string, brief: string, systemPrompt: SystemPromptTiers = SYSTEM, facts: () => HostEnvironment = () => environmentFacts(projectRoot)) {
  const history: ConversationMessage[] = [{ kind: "user", origin: "human", content: brief }];
  let connected: Awaited<ReturnType<StagedSdkClient["connect"]>> | undefined;
  const firstTools: readonly ToolDef[] = [LOOKUP];
  // A function return keeps the field's declared union; a constant would narrow it to "medium".
  const firstEffort = (): StreamOptions["reasoningEffort"] => "medium";
  const noPause = (): (() => Promise<void>) | undefined => undefined;
  const noProviderOptions = (): StreamOptions["providerOptions"] => undefined;
  const loop = {
    history,
    tools: firstTools,
    effort: firstEffort(),
    /** The role's provider options of each request, such as its thinking display. */
    providerOptions: noProviderOptions(),
    /** Runs after the route's entries read the request and before the client receives it, where the request waits on
     *  its records. */
    beforeStream: noPause(),
    async request(signal?: AbortSignal, onEvent?: Parameters<Awaited<ReturnType<StagedSdkClient["connect"]>>["stream"]>[1]): Promise<StreamResult> {
      const { tools, effort, providerOptions } = loop;
      const { attempt } = client.staged;
      history.push(...attempt.messagesToAppend?.(history, facts(), SHELL_CAPABILITIES) ?? []);
      connected ??= await client.connect();
      const prepared = (): StreamOptions => ({
        messages: projected(history, tools),
        tools, systemPrompt, reasoningEffort: effort, ...(signal === undefined ? {} : { signal }),
        ...(providerOptions === undefined ? {} : { providerOptions }),
      });
      // The route's entries read the request as prepared, and the request is prepared again with them.
      history.push(...attempt.requestEntries?.(prepared()) ?? []);
      await loop.beforeStream?.();
      const result = await connected.stream(prepared(), onEvent);
      if (result.error === undefined) history.push(assistantMessage(result));
      return result;
    },
    result(toolUseId: string, text: string, isError?: true) {
      history.push({ kind: "toolResult", toolUseId, content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
    },
  };
  return loop;
}

/** The agent id that each dispatcher request of `host` sent its message to, in order. */
export function dispatchedIds(requests: readonly RecordedRequest[]): readonly string[] {
  return requests.filter(isDispatcher).flatMap((request) => lastUserTexts(request).join("\n").match(/\ba[0-9a-f]{16}\b/gu) ?? []);
}

/** The effort that a request states. */
export function effortOf(request: RecordedRequest): string | undefined {
  const config = request.body["output_config"];
  return typeof config === "object" && config !== null && "effort" in config && typeof config.effort === "string" ? config.effort : undefined;
}

/** The dispatcher requests that a hosted request's transport record names. */
export function hiddenRequests(result: StreamResult) {
  return result.events.flatMap((event) => event.kind === "transport_context" ? event.context.hiddenRequests : []);
}

/**
 * The failures of a chat's first request and of a shared agent's first request on a token login whose token is made
 * up. The engine reads that account's policy from the first-party API before its gate plugin can ask, so `environment`
 * names no base URL, and only the engine's own debug line states why the read failed (`policyReadFault`).
 */
export async function madeUpTokenFailures(root: string, environment: { readonly [name: string]: string }): Promise<{ readonly chat: Error | undefined; readonly shared: Error | undefined }> {
  const [home, configDir, projectRoot, engineTemporary] = [join(root, "home"), join(root, "login"), join(root, "project"), join(root, "engine-tmp")];
  for (const dir of [home, configDir, projectRoot, engineTemporary]) mkdirSync(dir);
  return await withSdkClient({
    configDir, accountId: FAKE_ACCOUNT.accountUuid, projectRoot, wireModelId: "claude-haiku-5-5", contextLimit: 200_000,
    seams: { cliEnvironment: { ...environment, [TOKEN_LOGIN_VARIABLE]: "sk-ant-oat01-made-up-token", CLAUDE_CODE_TMPDIR: engineTemporary }, account: () => ({ home, user: "qualification" }) },
  }, async (open, stage) => {
    const [chat, shared] = await Promise.all([
      open().then((conversation) => conversation.stream({ messages: [{ kind: "user", origin: "human", content: "Say hello." }], tools: [LOOKUP], systemPrompt: SYSTEM })),
      stage({ sharedHost: TREE }).then((client) => agentLoop(client, projectRoot, "Say hello.").request()),
    ]);
    return { chat: chat.error, shared: shared.error };
  });
}
