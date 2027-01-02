import { describe, expect, test } from "bun:test";
import { completeSave } from "../../../../helpers/checkpoint-save.js";
import { projectFolders } from "../../../../helpers/directories.js";
import { RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { compactInput, resumeInput, type AgentLoopInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { ContentFilteredError, LlmStreamError, RequestBlockedError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import type { ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { RunLifecycle } from "../../../../../src/orchestration/agent-runtime/loop/turn/run-lifecycle.js";
import type { AgentLoopTerminal } from "../../../../../src/orchestration/agent-runtime/agent-loop-types.js";
import { chain, fakeAvailability, fakeClient } from "../llm/_provider-chain-harness.js";
import { heldCheckpoint, withSessionNotes } from "./_loop-fixtures.js";

const text = (value: string, blockKey: string): ProviderStreamEvent => ({ kind: "text_delta", text: value, blockKey });
const done = (stopReason: "end_turn" | "tool_use"): ProviderStreamEvent => ({ kind: "done", stopReason });
const probeCall = (id: string): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id, name: "probe", input: {} } }, done("tool_use")];

describe("a provider failure during a checkpoint save", () => {
  // The provider's own walk serves these runs, so an in-place retry and its exhaustion are the production ones. `answer`
  // decides each attempt: an error fails it. `saving` says whether the request still waits for its save.
  const task = (tokens: number): ConversationMessage[] => [{ kind: "user", content: "old task" }, { kind: "assistant", content: "w".repeat(tokens * 4) }, { kind: "user", content: "work" }];
  const finished: ProviderStreamEvent[] = [text("Task work done.", "done"), done("end_turn")];
  const blocked = () => new RequestBlockedError("This request was blocked.");
  const dropped = () => new LlmStreamError("socket hang up", "transient");
  async function runSaves(input: {
    readonly name: string;
    readonly prior: ConversationMessage[];
    readonly parked?: AgentLoopInput;
    readonly child?: true;
    /** A second route with this window, which every request reaches when the first one fails. */
    readonly secondRoute?: number;
    readonly interruptSave?: true;
    readonly answer: (saving: boolean, attempt: number) => Error | (ProviderStreamEvent | Error)[];
  }) {
    const { name } = input;
    const turn = new RunLifecycle<AgentLoopTerminal>();
    const requests: { saving: boolean; messages: ConversationMessage[] }[] = [];
    const fake = fakeClient("anthropic_api", async function* (options) {
      const texts = options.messages.map((message) => JSON.stringify(message.content));
      const saving = texts.findLastIndex((content) => content.includes("context window is exhausted")) > texts.findLastIndex((content) => content.includes("context window stays open"));
      requests.push({ saving, messages: [...options.messages] });
      if (saving && input.interruptSave && requests.length === 1) turn.interrupt();
      const answer = input.answer(saving, requests.length);
      for (const event of answer instanceof Error ? [answer] : answer) {
        if (event instanceof Error) throw normalizeProviderAttemptFailure(event);
        yield event;
      }
    });
    const client = chain({
      availability: fakeAvailability({}).availability, candidates: ["anthropic_api", ...input.secondRoute === undefined ? [] : ["openai_api" as const]],
      build: async (accessProvider) => ({ ...fake, accessProvider, modelFamily: "anthropic", model: "test-model", contextLimit: accessProvider === "anthropic_api" ? 1_000_000 : input.secondRoute ?? 1_000_000 }),
    });
    const history: ConversationMessage[] = [];
    const notices: string[] = [];
    const triggers: (number | undefined)[] = [];
    let resets = 0;
    let parks = 0;
    turn.start((signal) => runAgentLoop({
      client, signal, currentTurn: turn, ...withSessionNotes(new RequestToolMap([["probe", {
        name: "probe", description: "Probes", action: "file_read", isConcurrencySafe: true, inputSchema: { type: "object", properties: {} },
        execute: async () => ({ content: "probed", outcome: "ok", terminate: false }),
      }]]), heldCheckpoint()), systemPrompt: stableSystemPrompt("test"), instruction: null,
      executionCwd: "/scratch", userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: name, promptCacheKey: name, artifactScopeId: name, retrievalSessionId: name,
      ...(input.child ? { standingBrief: async () => ({ text: "The brief.", images: [] }) } : {}),
      persistence: { history: { append: (message) => { history.push(message); } } },
      seed: { kind: "resume", priorMessages: input.prior },
      onEvent: (event) => {
        if (event.kind === "compaction_done" && event.success) resets++;
        if (event.kind === "context_update") triggers.push(event.compactionTriggerTokens);
      },
      onSystemMessage: (notice) => { notices.push(notice); },
      ...(input.parked ? { inputSource: { drainPending: () => null, prepareWaitForInput: () => ({
        commit: async () => parks++ === 0 ? input.parked ?? null : null, cancel: async () => {},
      }) } } : {}),
    }));
    const result = await turn.done.catch((error: unknown) => error);
    return { result, requests, history: JSON.stringify(history), notices, triggers, resets, parks };
  }
  /** The request after the reset opens with the saved state, once, and holds nothing of the old context. */
  function expectFreshContext(run: Awaited<ReturnType<typeof runSaves>>): void {
    const fresh = JSON.stringify(run.requests.at(-1)?.messages);
    expect(fresh.split("saved state")).toHaveLength(2);
    expect(fresh).not.toContain("old task");
  }
  const KEPT = "The provider blocked the checkpoint save, so the context has been kept.";
  const NEAR_WINDOW = `${KEPT} Automatic compaction now runs at 850,000 tokens, near the model's context window.`;
  const AT_CONFIGURED = `${KEPT} Automatic compaction runs at 500,000 tokens.`;
  const OVERFLOW_ONLY = `${KEPT} Only context overflow recovery resets this context.`;

  test.each([["chat"], ["child"]] as const)("a blocked automatic save of a %s keeps the context, continues the run, and saves again at the window share", async (kind) => {
    let tasks = 0;
    const run = await runSaves({ name: `blocked-${kind}`, prior: task(600_000), ...(kind === "child" ? { child: true } : {}), answer: (saving) => {
      if (saving) return tasks === 0 ? blocked() : [...completeSave("saved state"), done("tool_use")];
      tasks++;
      if (tasks === 1) return probeCall("p1");
      // The third task request starts near the window.
      if (tasks === 2) return [text("w".repeat(1_100_000), "long"), ...probeCall("p2")];
      return finished;
    } });
    // The run ends in its own work, so an unattended owner counts no failed attempt.
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.resets).toBe(1);
    expect(run.notices).toEqual([NEAR_WINDOW]);
    // The block took the walk's in-place retries, then two requests of task work ran in the same context.
    const saving = run.requests.map((request) => request.saving);
    const retries = saving.indexOf(false);
    expect(retries).toBeGreaterThan(1);
    expect(saving.slice(retries)).toEqual([false, false, true, false]);
    expect(JSON.stringify(run.requests[retries]?.messages)).toContain("old task");
    expect(run.history.split("context window stays open")).toHaveLength(2);
    expect(run.triggers.at(0)).toBe(500_000);
    expect(run.triggers).toContain(850_000);
  });

  test("a save blocked at the window share leaves only overflow recovery", async () => {
    let tasks = 0;
    const run = await runSaves({ name: "blocked-at-share", prior: task(900_000), answer: (saving) => saving ? blocked() : ++tasks < 3 ? probeCall(`p${tasks}`) : finished });
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.resets).toBe(0);
    expect(run.notices).toEqual([OVERFLOW_ONLY]);
    expect(tasks).toBe(3);
    expect(run.triggers.at(-1)).toBe(0);
  });

  test.each([
    ["manual", compactInput(), blocked, [AT_CONFIGURED]],
    ["idle", compactInput("idle"), blocked, ["Idle compaction: saving session notes before the observed prompt cache expires.", AT_CONFIGURED]],
    ["idle", compactInput("idle"), dropped, [expect.any(String), expect.stringMatching(/^The checkpoint save failed, so the context has been kept\. ./)]],
  ] as const)("a parked %s compaction whose save the provider fails keeps its context and parks again", async (kind, parked, failure, notices) => {
    const run = await runSaves({ name: `parked-${kind}`, prior: task(1_000), parked, answer: (saving) => saving ? failure() : finished });
    expect(run.result).toEqual({ kind: "input_closed" });
    expect(run.resets).toBe(0);
    expect(run.parks).toBe(2);
    expect(run.notices).toEqual([...notices]);
    // The next turn reads that the order to save and stop no longer applies.
    expect(run.history).toContain("context window stays open");
    expect(run.requests.filter((request) => !request.saving)).toHaveLength(1);
  });

  test("a connection dropped during a save is retried as part of its request and loses nothing", async () => {
    let drops = 0;
    const run = await runSaves({ name: "dropped-save", prior: task(600_000), answer: (saving) => !saving ? finished : drops++ === 0 ? dropped() : [...completeSave("saved state"), done("tool_use")] });
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.resets).toBe(1);
    expect(run.notices).toEqual([]);
    // The save notice is the only one: no second notice asks for what the retry already carries.
    expect(run.history.split("<context_window_reminder>")).toHaveLength(2);
    expectFreshContext(run);
    expect(run.requests.map((request) => request.saving)).toEqual([true, true, false]);
  });

  test("a connection dropped after the save ran ends the round without another save", async () => {
    const run = await runSaves({ name: "dropped-after-save", prior: task(600_000), answer: (saving) => saving ? [...completeSave("saved state"), dropped()] : finished });
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.resets).toBe(1);
    expectFreshContext(run);
    expect(run.requests.map((request) => request.saving)).toEqual([true, false]);
  });

  test("an outage that outlasts a parked manual save ends the run, so the session waits and compacts again", async () => {
    const run = await runSaves({ name: "outage-manual", prior: task(1_000), parked: compactInput(), answer: (saving) => saving ? dropped() : finished });
    expect(run.result).toMatchObject({ _tag: "AllCandidatesExhausted" });
    expect(run.resets).toBe(0);
  });

  test("an outage that outlasts an automatic save ends the run as it ends any request, without a reset", async () => {
    const run = await runSaves({ name: "outage-save", prior: task(600_000), answer: () => dropped() });
    expect(run.result).toMatchObject({ _tag: "AllCandidatesExhausted" });
    expect(run.resets).toBe(0);
    expect(run.requests.every((request) => request.saving)).toBe(true);
    expect(run.history).toContain("context window stays open");
  });

  test("a save that the content filter stops each time keeps the context", async () => {
    const run = await runSaves({ name: "filtered-save", prior: task(600_000), answer: (saving) => saving ? new ContentFilteredError("filtered") : finished });
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.resets).toBe(0);
    expect(run.notices).toEqual([NEAR_WINDOW]);
    // The refusal ends the round at once: no recovery of refused task work asks for the save again.
    expect(run.requests.map((request) => request.saving)).toEqual([true, false]);
    expect(run.history).not.toContain("declined action");
  });

  test("a block is measured against the trigger that the save crossed, whatever the last route estimates", async () => {
    // The first route reports 520,000 tokens for a context that the second route estimates at 400,000.
    const usage: ProviderStreamEvent = { kind: "usage", final: true, inputTokens: 520_000, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 };
    let tasks = 0;
    const run = await runSaves({ name: "blocked-two-routes", prior: task(400_000), secondRoute: 600_000, answer: (saving, attempt) =>
      attempt > 60 ? new ContentFilteredError("the save repeats") : saving ? blocked() : ++tasks < 4 ? [usage, ...probeCall(`p${tasks}`)] : finished });
    expect(run.result).toEqual({ kind: "completed" });
    expect(run.notices).toEqual([NEAR_WINDOW]);
    expect(run.history.split("context window is exhausted")).toHaveLength(2);
    expect(tasks).toBe(4);
  });

  test("an interrupt of an automatic save withdraws its order, and the save is asked again after the Resume", async () => {
    let interrupted = false;
    const run = await runSaves({ name: "interrupted-save", prior: task(600_000), parked: resumeInput(), interruptSave: true, answer: (saving) => {
      if (saving && !interrupted) { interrupted = true; return dropped(); }
      return saving ? [...completeSave("saved state"), done("tool_use")] : finished;
    } });
    expect(run.resets).toBe(1);
    expect(run.notices).toEqual([]);
    expect(run.history.split("context window stays open")).toHaveLength(2);
  });

  test("an idle round that stays unsaved withdraws its order", async () => {
    const run = await runSaves({ name: "idle-unsaved", prior: task(1_000), parked: compactInput("idle"), answer: () => finished });
    expect(run.result).toEqual({ kind: "input_closed" });
    expect(run.resets).toBe(0);
    expect(run.requests).toHaveLength(5);
    expect(run.history.split("context window stays open")).toHaveLength(2);
    expect(run.notices.at(-1)).toBe("Idle checkpoint did not save session notes. Context has been kept.");
  });
});
