import { describe, it, expect } from "bun:test";

import type { ToolCall } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import {
  createObserverChain,
  createBudgetAwarenessObserver,
  createContextPressureObserver,
  type ContextUse,
} from "../../../../../src/orchestration/agent-runtime/loop/batch-observers.js";
import { createRepetitionGuard } from "../../../../../src/orchestration/agent-runtime/loop/nudges/doom-loop.js";

let callCount = 0;
function call(name: string, input: ToolCall["input"] = {}): ToolCall {
  return { id: `tu_${callCount++}`, name, input };
}

const none = new Set<string>();

describe("RepetitionGuard", () => {
  it("reports the third identical call, then only new repetitions until reset", () => {
    const guard = createRepetitionGuard();
    expect(guard.observeBatch([call("bash", { command: "bun run test" })], none)).toBeNull();
    expect(guard.observeBatch([call("bash", { command: "bun run test" })], none)).toBeNull();
    const notice = guard.observeBatch([call("bash", { command: "bun run test" })], none);
    expect(notice).toContain("<repetition_notice>");
    expect(notice).toContain("The same tool call has repeated 3 or more times");
    expect(guard.observeBatch([], none)).toBeNull();
    expect(guard.observeBatch([call("bash", { command: "bun run test" })], none)).toContain("<repetition_notice>");
    guard.reset();
    expect(guard.observeBatch([call("bash", { command: "bun run test" })], none)).toBeNull();
  });

  it("finds an ABAB cycle inside one batch", () => {
    const guard = createRepetitionGuard();
    const batch = Array.from({ length: 3 }, () => [call("Read", { file_path: "/a.ts" }), call("Write", { file_path: "/a.ts", content: "x" })]).flat();
    expect(guard.observeBatch(batch, none)).toContain("sequence of 2 tool calls");
  });

  it("does not fire for commands that differ only after a long shared prefix", () => {
    const guard = createRepetitionGuard();
    const prefix = `cd ${"/work/session/scratch".repeat(8)} && python3 -c "import pyarrow.parquet as pq; d = pq.read_table('data.parquet');`;
    const batch = ["print(d.num_rows)", "print(d.schema)", "print(d.column(0))"].map((tail) => call("bash", { command: `${prefix} ${tail}"` }));
    expect(guard.observeBatch(batch, none)).toBeNull();
  });

  it("distinguishes calls by their object-valued arguments", () => {
    const guard = createRepetitionGuard();
    expect(guard.observeBatch([
      call("edit", { ops: { path: "/a.ts", line: 1 } }),
      call("edit", { ops: { path: "/b.ts", line: 9 } }),
      call("edit", { ops: { path: "/c.ts", line: 4 } }),
    ], none)).toBeNull();
  });

  it("leaves a parked wait out of the history and keeps a wait that found nothing to wait for", () => {
    const guard = createRepetitionGuard();
    for (let i = 0; i < 3; i++) {
      const wait = call("process", { action: "wait" });
      expect(guard.observeBatch([wait], new Set([wait.id]))).toBeNull();
    }
    const notices = Array.from({ length: 3 }, () => guard.observeBatch([call("process", { action: "wait" })], none));
    expect(notices.slice(0, 2)).toEqual([null, null]);
    expect(notices.at(-1)).toContain("<repetition_notice>");
  });

  it("still finds a repeated failing call between parked waits", () => {
    const guard = createRepetitionGuard();
    const notices = Array.from({ length: 3 }, () => {
      const wait = call("process", { action: "wait" });
      return guard.observeBatch([call("bash", { command: "bun run missing-script" }), wait], new Set([wait.id]));
    });
    expect(notices.slice(0, 2)).toEqual([null, null]);
    expect(notices[2]).toContain("The same tool call");
  });
});

describe("ObserverChain", () => {
  it("isolates a throwing middle observer for every operation", async () => {
    const calls: string[] = [];
    const observer = (name: string, throws: boolean) => ({
      async onBatchSettled(): Promise<string | null> { calls.push(`${name}:batch`); if (throws) throw new Error(name); return name; },
      reset(): void { calls.push(`${name}:reset`); if (throws) throw new Error(name); },
    });
    const chain = createObserverChain([observer("first", false), observer("middle", true), observer("last", false)]);

    expect(await chain.onBatchSettled()).toEqual(["first", "last"]);
    chain.reset();
    expect(calls).toEqual(["first:batch", "middle:batch", "last:batch", "first:reset", "middle:reset", "last:reset"]);
  });
});

describe("BudgetAwarenessObserver", () => {
  it("stays silent until a limit runs low and repeats the notice only for another low limit or after reset", async () => {
    let info: { remainingCalls: number; remainingTokens: number } | null = null;
    const observer = createBudgetAwarenessObserver(() => info);
    expect(await observer.onBatchSettled()).toBeNull();
    info = { remainingCalls: 5, remainingTokens: 10_000 };
    expect(await observer.onBatchSettled()).toBeNull();
    info = { remainingCalls: Number.POSITIVE_INFINITY, remainingTokens: 5_000 };
    const first = await observer.onBatchSettled();
    expect(first).toContain("<workflow_budget_notice>");
    expect(first).toContain("Workflow budget running low: 5000 tokens remain. This agent can finish, but no attempt starts after the budget runs out.");
    expect(await observer.onBatchSettled()).toBeNull();
    info = { remainingCalls: 4, remainingTokens: 4_000 };
    expect(await observer.onBatchSettled()).toContain("4 attempts and 4000 tokens remain");
    observer.reset();
    expect(await observer.onBatchSettled()).not.toBeNull();
  });
});

describe("ContextPressureObserver", () => {
  const observe = (tools: readonly string[] = ["read", "bash"]) => {
    const use = { promptTokens: 0, contextWindow: 1_000_000, compactionTriggerTokens: 600_000, resets: 0 };
    const observer = createContextPressureObserver({ getContextUse: async () => use, capabilities: (term) => tools.includes(term) });
    const at = (promptTokens: number, change: Partial<ContextUse> = {}) => {
      Object.assign(use, { promptTokens }, change);
      return observer.onBatchSettled();
    };
    return { observer, at };
  };

  it("states the current size and the reset size above 60% of the reset size, not of the window", async () => {
    const { at } = observe();
    expect(await at(360_000)).toBeNull();
    const notice = await at(365_400);
    expect(notice).toContain("<context_pressure_notice>");
    expect(notice).toContain("Your context holds about 365,000 tokens and resets at about 600,000. A reset keeps your checkpoint and your files, and drops everything that you have read. From now on, write what your task needs from each part that you read to a file in your scratchpad directory before you read more. Do not shorten the task.");
  });

  it("asks only an agent that can write a file to write one", async () => {
    expect(await observe(["read", "write"]).at(400_000)).toContain("to a file in your scratchpad directory");
    const notice = await observe(["read", "search"]).at(400_000);
    expect(notice).toContain("Your context holds about 400,000 tokens and resets at about 600,000. A reset keeps your checkpoint, and drops everything that you have read. Do not shorten the task.");
    expect(notice).not.toMatch(/file|scratchpad/);
  });

  it("stays silent at or above the reset size, where the reset comes next", async () => {
    const { at } = observe();
    expect(await at(600_000)).toBeNull();
    expect(await at(640_000)).toBeNull();
    expect(await at(599_999)).toContain("<context_pressure_notice>");
  });

  it.each([{ compactionTriggerTokens: 0 }, { compactionTriggerTokens: undefined }])("measures against the window when no automatic reset is stated: %j", async (trigger) => {
    const { at } = observe();
    expect(await at(600_000, trigger)).toBeNull();
    expect(await at(610_000)).toContain("holds about 610,000 tokens and resets at about 1,000,000.");
  });

  it("speaks once in each context, also when a measurement falls below the mark, and again after a reset", async () => {
    const { observer, at } = observe();
    expect(await at(365_000)).not.toBeNull();
    // A provider can count fewer tokens than the estimate that the notice read. That is the same context.
    expect(await at(355_000)).toBeNull();
    expect(await at(400_000)).toBeNull();
    expect(await at(30_000, { resets: 1 })).toBeNull();
    expect(await at(400_000)).not.toBeNull();
    expect(await at(410_000)).toBeNull();
    observer.reset();
    expect(await at(410_000)).not.toBeNull();
  });
});
