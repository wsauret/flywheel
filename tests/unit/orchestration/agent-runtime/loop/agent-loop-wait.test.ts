import { describe, expect, test } from "bun:test";
import { createSettledBatchObservation, createWaitToolPolicy } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop-wait.js";
import type { ToolCall } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { processToolDefinition } from "../../../../../src/orchestration/agent-runtime/tools/sessions/process.js";
import { ChatTurnMailbox } from "../../../../../src/orchestration/chat/turn-mailbox.js";

/** The name a model calls the process tool by. */
const PROCESS_TOOL_NAME = processToolDefinition(false, true).name;
const waitCall: ToolCall = { id: "t1", name: PROCESS_TOOL_NAME, input: { action: "wait" } };

describe("wait tool policy delivery", () => {
  test("process waits park with bounded estimates until work ends, then notify the mailbox", () => {
    // The agent loop wires the enqueue as an arrow, never as a detached method
    // reference: every InputSource implementation is a class whose enqueue
    // methods read `this`, and a detached reference crashes with
    // "undefined is not an object (evaluating 'this.enqueue')".
    const mailbox = new ChatTurnMailbox();
    const durations: (number | undefined)[] = [];
    let live = true;
    const policy = createWaitToolPolicy(
      () => live,
      (seconds) => { durations.push(seconds); },
      (text) => mailbox.enqueueRuntimeNotice(text),
    );

    policy.settleWaitCalls([{ ...waitCall, input: { action: "wait", soft_timeout: 600 } }]);
    policy.settleWaitCalls([{ ...waitCall, input: { action: "wait", soft_timeout: 7200 } }]);
    policy.settleWaitCalls([waitCall]);
    expect(durations).toEqual([600, 3600, 240]);
    expect(mailbox.hasPending).toBe(false);
    for (const soft_timeout of [0, -1, Infinity, Number.NaN, "7200"]) {
      expect(policy.isWaitCall({ ...waitCall, input: { action: "wait", soft_timeout } })).toBe(false);
    }

    live = false;
    expect(policy.isWaitCall(waitCall)).toBe(true);
    // A named wait parks, because the native tool ignores the id.
    const native = { registrationId: "process.native" };
    expect(policy.isWaitCall({ id: "t5", name: PROCESS_TOOL_NAME, ...native, input: { action: "wait", process_id: "process-1" } })).toBe(true);
    expect(policy.isWaitCall({ id: "t6", name: PROCESS_TOOL_NAME, input: { action: "wait", process_id: "process-1" } })).toBe(true);
    expect(policy.settleWaitCalls([waitCall])).toBe(false);
    expect(durations).toHaveLength(3);
    expect(mailbox.drainPending()).toMatchObject({ kind: "message", origin: "silent-system", runtimeNotice: true, text: expect.stringContaining("<wait_notification>") });
  });

  test("reply-owned waits carry no expiry, while a mixed batch carries the explicit process estimate", () => {
    const durations: (number | undefined)[] = [];
    const reply: ToolCall = { id: "reply", name: "message_session", input: { wait: true } };
    const policy = createWaitToolPolicy(() => true, (seconds) => { durations.push(seconds); }, undefined, (id) => id === reply.id);
    expect(policy.isWaitCall(reply)).toBe(true);
    policy.settleWaitCalls([reply]);
    policy.settleWaitCalls([reply, { ...waitCall, input: { action: "wait", soft_timeout: 600 } }]);
    expect(durations).toEqual([undefined, 600]);
  });
});

describe("settled wait batches", () => {
  test("a batch of native waits reads the live background work once, whatever its size", async () => {
    // The read scans the session's background work, so it must not run once per call.
    for (const size of [1, 32]) {
      let reads = 0;
      const policy = createWaitToolPolicy(() => { reads += 1; return true; }, () => undefined);
      const observation = createSettledBatchObservation(policy, () => undefined, () => undefined);
      const calls = Array.from({ length: size }, (_, index): ToolCall => ({ ...waitCall, id: `w${index}` }));
      expect(await observation.observe(calls, calls.map((call) => ({ toolUseId: call.id, outcome: "ok" as const })), "ok")).toBe(true);
      expect({ size, reads }).toEqual({ size, reads: 1 });
    }
  });
});

describe("yield placeholder calls", () => {
  const bash = (command: string): ToolCall => ({ id: "tc", name: "bash", input: { command } });
  // A yield placeholder is a wait call; no reply wait is open, so nothing else makes a bash call one.
  const isYieldPlaceholderToolCall = (call: ToolCall, pending: boolean) => createWaitToolPolicy(() => pending, () => undefined).isWaitCall(call);

  test("only pending work lets a bare tick or an explicit wait park the loop", () => {
    for (const command of ["true", "sleep 1", "echo waiting; yielding"]) {
      expect(isYieldPlaceholderToolCall(bash(command), false), command).toBe(false);
      expect(isYieldPlaceholderToolCall(bash(command), true), command).toBe(true);
    }
  });

  test("accepts chains of bare ticks, including fractional sleep and comments", () => {
    expect(isYieldPlaceholderToolCall(bash("true && :; sleep 0.5; sleep 5s # tick"), true)).toBe(true);
  });

  test("recognizes wait intent on a leading no-op even with trailing words", () => {
    for (const command of ["echo yielding turn", 'printf "standing by"', "sleep 1 # holding; foo", ": # idle"]) {
      expect(isYieldPlaceholderToolCall(bash(command), true), command).toBe(true);
    }
  });

  test("arguments, missing durations and trailing work disqualify bare ticks", () => {
    for (const command of ["true foo", "truecmd", "true && bun run build", "sleep", "sleep 2; bun run test"]) {
      expect(isYieldPlaceholderToolCall(bash(command), true), command).toBe(false);
    }
  });

  test("applies to the bash tool, including a recorded exec call, and to no other tool", () => {
    expect(isYieldPlaceholderToolCall({ id: "tc", name: "exec", input: { command: "echo waiting" } }, true)).toBe(true);
    expect(isYieldPlaceholderToolCall({ id: "tc", name: "read", input: { command: "echo waiting" } }, true)).toBe(false);
    expect(isYieldPlaceholderToolCall({ id: "tc", name: "bash", input: {} }, true)).toBe(false);
  });

  test("only the leading no-op can express wait intent, and it cannot write a file", () => {
    for (const command of ["bun run build # waiting", "echo done", "sleep 1; cat pending.log", "printf ok > /scratch/idle.marker", "echo started >> pending.log"]) {
      expect(isYieldPlaceholderToolCall(bash(command), true), command).toBe(false);
    }
  });

  test("a background launch starts work instead of yielding", () => {
    expect(isYieldPlaceholderToolCall({ id: "tc", name: "bash", input: { command: "echo waiting", background: true } }, true)).toBe(false);
  });
});
