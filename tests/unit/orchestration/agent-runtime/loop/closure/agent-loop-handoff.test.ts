import { describe, expect, test } from "bun:test";

import { createHandoffTracker } from "../../../../../../src/orchestration/agent-runtime/loop/closure/agent-loop-handoff.js";
import type { ToolResultEntry } from "../../../../../../src/orchestration/agent-runtime/loop/turn/agent-state.js";
import { HandoffCorrectionExhausted } from "../../../../../../src/orchestration/agent-runtime/handoff-failures.js";
import type { ToolCall } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import { toTextParts } from "../../../../../../src/infra/providers/llm/tool-output-part-schema.js";
import { LANDED, REFUSED, workCopyEnvironment } from "../../../../../helpers/work-copy.js";

let nextId = 0;

function handoffCall(): ToolCall {
  return { id: `tc_${nextId++}`, name: "handoff", input: { summary: "x" } };
}

function batch(outcome: ToolResultEntry["outcome"], errorText = "schema mismatch") {
  const call = handoffCall();
  return {
    toolCalls: [call],
    toolResults: [{ toolUseId: call.id, content: toTextParts(errorText), outcome }],
  };
}

describe("createHandoffTracker", () => {
  test("decides each handoff once at stream start and admits only a later response's correction after closing", () => {
    let block = true;
    let reads = 0;
    let admissions = 0;
    const tracker = createHandoffTracker({
      background: {
        assertHandoffReady() { reads++; return block ? { active: 1, pending: 0, activeDescriptions: ["review"], pendingDescriptions: [] } : null; },
        stopAdmission() {},
      },
      onStarted() { admissions++; },
    });
    const request = tracker.request();
    const refused = handoffCall();
    request.start(refused);
    block = false;
    request.start(refused);
    expect(request.refuse(refused)).toMatchObject({ outcome: "blocked", content: expect.stringContaining("review") });
    expect(tracker.isHandingOff).toBe(false);
    expect(request.refuse({ id: "read", name: "read", input: {} })).toBeUndefined();
    const admitted = handoffCall();
    request.start(admitted);
    block = true;
    request.start(admitted);
    expect(request.refuse(admitted)).toBeUndefined();
    expect([reads, admissions]).toEqual([2, 1]);
    expect(request.refuse(handoffCall())).toMatchObject({ outcome: "blocked", content: expect.stringContaining("session ended") });
    expect(request.refuse({ id: "read", name: "read", input: {} })).toMatchObject({ outcome: "blocked" });
    expect(tracker.request().refuse(handoffCall())).toBeUndefined();
    expect([reads, admissions]).toEqual([2, 1]);
  });

  test("a reminder refuses every handoff of its request without starting one, and a handoff of a later request starts", () => {
    const reminders = ["[worktree reminder] - /wt"];
    let admissions = 0;
    const tracker = createHandoffTracker({ reminder: () => reminders.shift(), onStarted() { admissions++; } });
    const request = tracker.request();
    const refusals = [handoffCall(), handoffCall()].map((call) => request.refuse(call));
    expect(refusals.map((refusal) => refusal?.outcome)).toEqual(["blocked", "blocked"]);
    expect(refusals.every((refusal) => String(refusal?.content).includes("- /wt"))).toBe(true);
    expect([tracker.isHandingOff, admissions]).toEqual([false, 0]);
    expect(tracker.request().refuse(handoffCall())).toBeUndefined();
    expect([tracker.isHandingOff, admissions]).toEqual([true, 1]);
  });

  test("opens the agent again for a reminder of what a landing leaves behind and for a conflict, and tells only of the conflict", async () => {
    const left = ["The branch fix-1 stays on the machine."];
    const landings = [REFUSED, LANDED];
    const copy = workCopyEnvironment({ leftBehind: () => left.shift(), land: () => landings.shift()! });
    const refused: boolean[] = [];
    const tracker = createHandoffTracker({
      landing: { copy: copy.environment.workCopy!, sessionId: "agent", onRefused: (reopened) => { refused.push(reopened); } },
    });
    const handOff = async () => {
      const request = tracker.request();
      expect(request.refuse(handoffCall())).toBeUndefined();
      return request.land!();
    };
    expect(await handOff()).toMatchObject({ outcome: "blocked", content: expect.stringContaining("fix-1") });
    expect([tracker.isHandingOff, refused, copy.log]).toEqual([false, [], []]);
    expect(await handOff()).toMatchObject({ outcome: "blocked", content: expect.stringContaining("Both versions wait") });
    expect([tracker.isHandingOff, refused, copy.log]).toEqual([false, [false], ["land handoff"]]);
    expect(await handOff()).toBeUndefined();
    expect([tracker.isHandingOff, refused]).toEqual([true, [false]]);
  });

  test("ignores pre-admission blocks, provider failures and interruptions before the third handoff error", () => {
    const tracker = createHandoffTracker();
    const read: ToolCall = { id: "tc_read", name: "read", input: { path: "/scratch/x" } };
    expect(tracker.recordBatch([read], [{ toolUseId: read.id, content: toTextParts("nope"), outcome: "error" }], "ok")).toBe(false);

    const blocked = batch("blocked");
    expect(tracker.recordBatch(blocked.toolCalls, blocked.toolResults, "ok")).toBe(false);
    const first = batch("error");
    tracker.request().start(first.toolCalls[0]!);
    expect(tracker.recordBatch(first.toolCalls, first.toolResults, "ok")).toBe(false);
    const unserved = batch("error");
    expect(tracker.recordBatch(unserved.toolCalls, unserved.toolResults, "stream_error")).toBe(false);
    const interrupted = batch("interrupted");
    expect(tracker.recordBatch(interrupted.toolCalls, interrupted.toolResults, "ok")).toBe(false);
    const second = batch("error");
    expect(tracker.recordBatch(second.toolCalls, second.toolResults, "ok")).toBe(false);
    const last = batch("error", "required field `summary` is missing");
    expect(() => tracker.recordBatch(last.toolCalls, last.toolResults, "ok")).toThrow(
      /3 consecutive attempts.*required field `summary` is missing$/,
    );
  });

  test("long error text is excerpted in the exhaustion message", () => {
    const tracker = createHandoffTracker();
    const longError = "e".repeat(1000);
    for (let i = 0; i < 2; i++) {
      const b = batch("error");
      tracker.recordBatch(b.toolCalls, b.toolResults, "ok");
    }
    const last = batch("error", longError);
    let message = "";
    try {
      tracker.recordBatch(last.toolCalls, last.toolResults, "ok");
    } catch (err) {
      if (!(err instanceof HandoffCorrectionExhausted)) throw err;
      message = err.message;
    }
    expect(message).toContain("…");
    expect(message.length).toBeLessThan(600);
  });
});
