/**
 * Subagent runners rebuild only on explicit model reassignment. A provider
 * fault that can clear runs the child again, and the fault ends the dispatch
 * only after six fresh attempts in a row.
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as abort from "../../../../../src/infra/timing/abort.js";

import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import { createChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js";
import type { AgentRunResult, AgentRunTerminal, Agent, AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js";
import { childTask, createNotificationCapture, makeContext, makeDeps, TEST_RATIONALE } from "./_fixtures.js";

interface AttemptRecord {
  options: AgentOptions;
  sent: string;
}

/** Each runner resolves with the next terminal in `script`; when the script
 *  runs out, every further runner completes with `finalText`. */
function makeFlakyRunnerFactory(script: AgentRunTerminal[], finalText: string) {
  const attempts: AttemptRecord[] = [];
  const factory = (options: AgentOptions): Agent => {
    const terminal = script[attempts.length];
    const record: AttemptRecord = { options, sent: "" };
    attempts.push(record);
    const { promise, resolve } = Promise.withResolvers<AgentRunResult>();
    return {
      send(text: string): void {
        record.sent = text;
        setTimeout(() => {
          if (!terminal) {
            options.onEvent(createRuntimeEvent("model.assistant_message.recorded", {
              type: "model.assistant_message.recorded",
              ...(options.purpose.kind === "subagent" ? { parent_tool_use_id: options.purpose.parentToolUseId } : {}),
              message: { content: [{ type: "text", text: finalText }], usage: { input_tokens: 100 } },
            }));
          }
          resolve({ servedRequests: 0, durationMs: 1, providerSessionKey: "agent-mock", terminal: terminal ?? { kind: "completed" } });
        }, 0);
      },
      abort() {},
      done: promise,
    };
  };
  return { factory, attempts };
}

/** Ends each recovery pause at once and records its length. */
function instantRecoveryPauses() {
  const realSleep = abort.abortableSleep;
  const pauses: number[] = [];
  const sleep = spyOn(abort, "abortableSleep").mockImplementation((ms, signal) => {
    if (ms < 5_000) return realSleep(ms, signal);
    pauses.push(ms);
    return Promise.resolve();
  });
  return { pauses, [Symbol.dispose]: () => { sleep.mockRestore(); } };
}

describe("subagent runner recovery", () => {
  it("completes the child in one runner with its durable conversation", async () => {
    const { factory, attempts } = makeFlakyRunnerFactory(
      [],
      "recovered and finished",
    );
    const completion = createNotificationCapture();
    const tool = createSubagentDispatch(makeDeps({ createRunner: factory, backgroundTasks: completion.backgroundTasks }));

    await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext({ toolUseId: "tc_recover" }));
    const notification = await completion.next;

    expect(attempts.length).toBe(1);
    const first = attempts[0];
    if (!first) throw new Error("expected an attempt record");
    const firstConversation = first.options.conversation;
    expect(firstConversation.kind).toBe("durable-tree");
    if (firstConversation.kind !== "durable-tree") throw new Error("Expected durable subagent conversation");
    expect(firstConversation.priorMessages).toEqual([{ kind: "user", content: "find stuff" }, { kind: "user", content: childTask(first.options), origin: "system" }]);
    expect(first.sent).toBe("find stuff");
    expect(notification).toContain("<status>completed</status>");
    expect(notification).toContain("recovered and finished");
  });

  it("a persistent overload ends the dispatch after six fresh attempts with doubling pauses", async () => {
    using recovery = instantRecoveryPauses();
    const alwaysOverloaded = Array.from({ length: 7 }, (): AgentRunTerminal => ({
      kind: "api_overloaded",
      message: '{"type":"overloaded_error","message":"Overloaded"}',
    }));
    const { factory, attempts } = makeFlakyRunnerFactory(alwaysOverloaded, "unreachable");
    const completion = createNotificationCapture();
    const tool = createSubagentDispatch(makeDeps({ createRunner: factory, backgroundTasks: completion.backgroundTasks }));

    await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext({ toolUseId: "tc_exhaust" }));
    const notification = await completion.next;

    expect(attempts.length).toBe(7);
    expect(recovery.pauses).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000]);
    expect(notification).toContain("<status>failed</status>");
    // The canonical description from the shared resilience layer, identical
    // to what chat and workers surface for the same failure.
    expect(notification).toContain("Overloaded");
    expect(notification).not.toContain("re-dispatch");
    expect(notification).not.toContain("'general' subagent");
  });

  it("non-retryable failures do not trigger recovery attempts", async () => {
    const { factory, attempts } = makeFlakyRunnerFactory(
      [{ kind: "api_error", message: "401 invalid api key", recovery: { kind: "none" } }],
      "unreachable",
    );
    const completion = createNotificationCapture();
    const tool = createSubagentDispatch(makeDeps({ createRunner: factory, backgroundTasks: completion.backgroundTasks }));

    await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext({ toolUseId: "tc_fatal" }));
    const notification = await completion.next;

    expect(attempts.length).toBe(1);
    expect(notification).toContain("<status>failed</status>");
  });
});

describe("subagent recovery edge paths", () => {
  it("persistent disconnects retain their cause without redispatch advice", async () => {
    using _recovery = instantRecoveryPauses();
    const alwaysDropping = Array.from({ length: 7 }, (): AgentRunTerminal => ({
      kind: "transient_disconnect",
      message: "socket hang up",
    }));
    const { factory } = makeFlakyRunnerFactory(alwaysDropping, "unreachable");
    const completion = createNotificationCapture();
    const tool = createSubagentDispatch(makeDeps({ createRunner: factory, backgroundTasks: completion.backgroundTasks }));

    await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext({ toolUseId: "tc_disconnect" }));
    const notification = await completion.next;

    expect(notification).toContain("<status>failed</status>");
    expect(notification).toContain("socket hang up");
    expect(notification).not.toContain("re-dispatch");
    expect(notification).not.toContain("'general' subagent");
  });

  it("a person stopping a queued dispatch settles it as stopped, not a mid-run failure", async () => {
    // Runs until aborted; abort settles the runner as aborted so the
    // notification batch (which waits for every active subagent) can fire.
    const neverFinishing = (): Agent => {
      const { promise, resolve } = Promise.withResolvers<AgentRunResult>();
      return {
        send(): void {},
        abort() { resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }); },
        done: promise,
      };
    };
    const queuedNotification = Promise.withResolvers<string>();
    const backgroundTasks = createBackgroundWorkRegistry({
      kind: "workflow",
      enqueueNotification: (text) => { if (text.includes("wait in line")) queuedNotification.resolve(text); },
    });
    const deps = makeDeps({
      createRunner: neverFinishing,
      backgroundTasks,
      childSlots: createChildSlotRegistry(1),
    });
    const tool = createSubagentDispatch(deps);

    // First dispatch occupies the only slot; the second queues.
    await tool.execute({ persona: "explorer", description: "occupy", rationale: TEST_RATIONALE, prompt: "occupy" }, makeContext({ toolUseId: "tc_hold" }));
    const queuedAck = await tool.execute({ persona: "explorer", description: "wait in line", rationale: TEST_RATIONALE, prompt: "wait in line" }, makeContext({ toolUseId: "tc_queued" }));
    expect(JSON.parse(queuedAck.content).status).toBe("queued");

    backgroundTasks.terminate("tc_queued");
    backgroundTasks.terminate("tc_hold");
    const cancelled = await queuedNotification.promise;
    expect(cancelled).toContain("was canceled by the person");
    expect(cancelled).not.toContain("failed mid-run");
  });
});
