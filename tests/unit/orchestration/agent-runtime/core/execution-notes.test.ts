import { describe, expect, it } from "bun:test";

import { createExecutionNotesHook } from "../../../../../src/orchestration/agent-runtime/loop/nudges/execution-notes.js";
import type { ToolCall } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import type { ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { makeContext } from "../tools/_fixtures.js";

let nextId = 0;

function bashCall(command: string): ToolCall {
  return { id: `tc-${nextId++}`, name: "bash", input: { command } };
}

function bashResult(content: string, details: { exitCode?: number; durationMs?: number; noMatch?: true }): ToolResult {
  return { content, outcome: "ok", details: details.exitCode === undefined ? { background: true } : { background: false, durationMs: 1, ...details } };
}

const ctx = makeContext();

describe("execution notes hook", () => {
  it("treats identical unrecognized failure output as the same error", () => {
    const hook = createExecutionNotesHook();
    const failure = () => bashResult("(no output)\n[exit code: 7]", { exitCode: 7, durationMs: 5 });
    hook(bashCall("a"), failure(), ctx);
    const second = hook(bashCall("b"), failure(), ctx);
    expect(second.content).toContain("Execution note: the same error has now occurred twice");
    expect(second.outcome).toBe("ok");
    expect(second.details).toEqual({ background: false, exitCode: 7, durationMs: 5 });
  });

  it("notes only matching failures once per streak and re-arms after success", () => {
    const hook = createExecutionNotesHook();
    const fail = () => hook(bashCall("lint"), bashResult("src/b.ts(3,1): error TS2552: Cannot find name 'y'.\n[exit code: 2]", { exitCode: 2 }), ctx).content;
    hook(bashCall("lint"), bashResult("src/a.ts(10,5): error TS2304: Cannot find name 'x'.\n[exit code: 2]", { exitCode: 2 }), ctx);
    expect(fail()).not.toContain("Execution note:");
    expect(fail()).toContain("Execution note: the same error has now occurred twice");
    expect(fail()).not.toContain("Execution note:");

    hook(bashCall("ok"), bashResult("fine", { exitCode: 0 }), ctx);
    expect(fail()).not.toContain("Execution note:");
    expect(fail()).toContain("Execution note: the same error has now occurred twice");
  });

  it("neither counts a search that found nothing nor lets it end a streak", () => {
    const hook = createExecutionNotesHook();
    const search = () => hook(bashCall("rg x"), bashResult("(no output)\n[exit code: 1]", { exitCode: 1, noMatch: true }), ctx).content;
    const compile = () => hook(bashCall("tsc"), bashResult("src/a.ts(1,1): error TS2304: Cannot find name 'x'.\n[exit code: 2]", { exitCode: 2 }), ctx).content;
    search();
    expect(search()).not.toContain("Execution note:");
    expect(compile()).not.toContain("Execution note:");
    expect(search()).not.toContain("Execution note:");
    expect(compile()).toContain("Execution note: the same error has now occurred twice");
  });

  it("notes every registration of the shell and no other tool", () => {
    // As the exposure planner maps them: each registration to the tool it serves.
    const planned = makeContext({ toolNames: { logical: (name) => ({ exec: "bash", apply_patch: "edit" })[name] ?? name, presented: (name) => name } });
    for (const [name, noted] of [["bash", true], ["exec", true], ["edit", false], ["apply_patch", false]] as const) {
      const hook = createExecutionNotesHook();
      const failure = () => bashResult("Error: stuck\n[exit code: 1]", { exitCode: 1 });
      hook({ id: `${name}-1`, name, input: { command: "a" } }, failure(), planned);
      const second = hook({ id: `${name}-2`, name, input: { command: "b" } }, failure(), planned);
      expect(String(second.content).includes("Execution note:")).toBe(noted);
    }
  });

  it("ignores results without exit codes", () => {
    const hook = createExecutionNotesHook();
    const background = bashResult("Started in background. PID: 1.", {});
    expect(hook(bashCall("sleep 100 &"), background, ctx)).toBe(background);
  });

  it("rejects malformed internal bash result details", () => {
    const hook = createExecutionNotesHook();
    const malformed: ToolResult = { content: "bad", outcome: "error", details: { exitCode: "1" } };
    expect(() => hook(bashCall("bad"), malformed, ctx)).toThrow();
  });
});
