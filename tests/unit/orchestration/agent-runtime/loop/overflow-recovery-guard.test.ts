import { describe, expect, test } from "bun:test";
import { messageInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";

import { ApiError } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js";
import { ContextLengthExceededError, OutputLengthExceededError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import type { AgentLoopOptions } from "../../../../../src/orchestration/agent-runtime/agent-loop-types.js";
import type { ModelClient, ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { asModelClient } from "../_model-client.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { withSessionNotes } from "../context/_loop-fixtures.js";
import { emptyConversationCheckpoint } from "../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js";
import { projectFolders } from "../../../../helpers/directories.js";

/** A loop that runs `client` over `tools` and appends each recorded message to `history`. */
function loopOptions(client: ModelClient, tools: AgentLoopOptions["tools"], history: ConversationMessage[]): AgentLoopOptions {
  return {
    userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), providerSessionKey: "output-overflow", promptCacheKey: "output-overflow", artifactScopeId: "output-overflow", retrievalSessionId: "output-overflow",
    tools,
    client,
    systemPrompt: stableSystemPrompt("test"),
    instruction: "write the report",
    executionCwd: "/scratch",
    seed: { kind: "fresh" },
    onEvent: () => {},
    persistence: { history: { append: (message) => { history.push(structuredClone(message)); } } },
  };
}

type ScriptedResponse = { kind: "context_overflow" } | { kind: "overflow"; partial: string } | { kind: "complete"; events: ProviderStreamEvent[] };

/** Plays `script` one response per request. A request past the script fails
 *  with an ApiError, so an unbounded continuation loop ends instead of hanging. */
function scriptedOutputClient(script: readonly ScriptedResponse[]) {
  let requests = 0;
  const client = asModelClient({
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test-model",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
      const response = script[requests++];
      if (!response) throw new ApiError({ message: "request past the scripted responses", recovery: { kind: "none" } });
      if (response.kind === "context_overflow") throw normalizeProviderAttemptFailure(new ContextLengthExceededError());
      if (response.kind === "complete") {
        yield* response.events;
        return;
      }
      yield { kind: "text_delta", text: response.partial, blockKey: "text" };
      throw normalizeProviderAttemptFailure(new OutputLengthExceededError());
    },
    priceFor() { return { status: "unavailable", reason: "missing-rate-card" }; },
  });
  return { client, requests: () => requests };
}

const echoTool: RuntimeTool = {
  name: "echo",
  action: "shell_exec",
  description: "echo tool",
  inputSchema: { type: "object" },
  isConcurrencySafe: true,
  execute: async () => ({ content: "echoed", outcome: "ok" }),
};

function runScripted(client: ReturnType<typeof scriptedOutputClient>["client"], history: ConversationMessage[], inputSource?: AgentLoopOptions["inputSource"], options: Pick<AgentLoopOptions, "signal" | "flushCanonicalMessages"> = {}) {
  return runAgentLoop({
    ...options,
    ...loopOptions(client, new RequestToolMap([[echoTool.name, echoTool]]), history),
    ...(inputSource ? { inputSource } : {}),
  });
}

const overflow = (partial: string): ScriptedResponse => ({ kind: "overflow", partial });
const finalText: ScriptedResponse = { kind: "complete", events: [{ kind: "text_delta", text: "Done.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }] };

const contextOverflow: ScriptedResponse = { kind: "context_overflow" };
const toolCall: ScriptedResponse = { kind: "complete", events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "echo", input: {} } }, { kind: "done", stopReason: "tool_use" }] };

describe("context overflow recovery", () => {
  test("a second overflow stops after one reset and warns that the checkpoint may be stale", async () => {
    const { client, requests } = scriptedOutputClient([contextOverflow, contextOverflow]);
    const { tools, checkpoint } = withSessionNotes(new Map(), {
      read: async () => emptyConversationCheckpoint(),
      save: async () => emptyConversationCheckpoint(),
      replace: async () => emptyConversationCheckpoint(),
      decide: async () => emptyConversationCheckpoint(),
    });
    const history: ConversationMessage[] = [];

    expect(await runAgentLoop({ ...loopOptions(client, tools, history), checkpoint })).toEqual({ kind: "context_overflow" });
    expect(requests()).toBe(2);
    expect(JSON.stringify(history.at(-1))).toContain("This reset came before a checkpoint save, so the checkpoint above may not include the latest work.");
  });

  test("a new user request after a context reset earns another reset", async () => {
    const { client, requests } = scriptedOutputClient([contextOverflow, contextOverflow, finalText]);
    const { tools, checkpoint } = withSessionNotes();
    let resets = 0;
    let delivered = false;
    const run = runAgentLoop({
      ...loopOptions(client, tools, []), checkpoint,
      onEvent(event) { if (event.kind === "compaction_done" && event.success) resets++; },
      inputSource: { drainPending() {
        if (resets === 0 || delivered) return null;
        delivered = true;
        return messageInput("new task", { origin: "human" });
      } },
    });
    expect(await run).toEqual({ kind: "completed" });
    expect(resets).toBe(2);
    expect(requests()).toBe(3);
  });

  test("a served tool response earns another reset in the same turn", async () => {
    const { client, requests } = scriptedOutputClient([contextOverflow, toolCall, contextOverflow, finalText]);
    const { tools, checkpoint } = withSessionNotes(new Map([[echoTool.name, echoTool]]));
    const history: ConversationMessage[] = [];

    expect(await runAgentLoop({ ...loopOptions(client, tools, history), checkpoint })).toEqual({ kind: "completed" });
    expect(requests()).toBe(4);
    expect(history.filter((message) => message.kind === "toolResult")).toHaveLength(1);
  });
});

describe("output overflow continuation", () => {
  test.each(["none", "silent-system", "wake"] as const)("two automatic continuations keep every partial, and a third overflow stops despite %s input", async (notification) => {
    const { client, requests } = scriptedOutputClient([overflow("part 1"), overflow("part 2"), overflow("part 3"), finalText]);
    const history: ConversationMessage[] = [];
    let delivered = 0;
    const inputSource: AgentLoopOptions["inputSource"] = {
      drainPending: () => {
        if (notification === "none" || requests() === 0 || requests() > 3 || delivered === requests()) return null;
        delivered = requests();
        return notification === "wake" ? { kind: "wake" } : messageInput("background update", { origin: "silent-system" });
      },
    };

    await expect(runScripted(client, history, inputSource)).rejects.toMatchObject({ _tag: "OutputOverflow" });

    expect(requests()).toBe(3);
    expect(delivered).toBe(notification === "none" ? 0 : 3);
    expect(history.flatMap((message) => message.kind === "assistant" ? [{ content: message.content, incomplete: message.incomplete }] : []))
      .toEqual(["part 1", "part 2", "part 3"].map((text) => ({ content: [{ type: "text", text }], incomplete: true })));
    // Background messages replace the resume prompt, but cannot extend the allowance.
    expect(history.filter((message) => message.kind === "user")).toHaveLength(notification === "none" ? 3 : notification === "silent-system" ? 4 : 1);
  });

  test("a successful response restores the continuation allowance", async () => {
    const { client, requests } = scriptedOutputClient([overflow("a"), overflow("b"), toolCall, overflow("c"), overflow("d"), finalText]);

    expect(await runScripted(client, [])).toEqual({ kind: "completed" });
    expect(requests()).toBe(6);
  });

  test("cancellation at the third overflow settlement takes priority over the cap", async () => {
    const { client, requests } = scriptedOutputClient([overflow("a"), overflow("b"), overflow("c"), finalText]);
    const controller = new AbortController();
    const history: ConversationMessage[] = [];

    expect(await runScripted(client, history, undefined, {
      signal: controller.signal,
      flushCanonicalMessages: async () => { if (requests() === 3) controller.abort(); },
    })).toEqual({ kind: "aborted" });
    expect(requests()).toBe(3);
    expect(history.filter((message) => message.kind === "assistant")).toHaveLength(3);
  });

  test("a new user request restores the continuation allowance", async () => {
    const { client, requests } = scriptedOutputClient([overflow("a"), overflow("b"), overflow("c"), overflow("d"), finalText]);
    let delivered = false;
    const inputSource = {
      drainPending: () => {
        if (delivered || requests() !== 2) return null;
        delivered = true;
        return messageInput("new request", { origin: "human" });
      },
    };

    expect(await runScripted(client, [], inputSource)).toEqual({ kind: "completed" });
    expect(requests()).toBe(5);
  });
});
