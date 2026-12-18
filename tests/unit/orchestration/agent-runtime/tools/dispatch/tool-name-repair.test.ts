import { describe, expect, it } from "bun:test";
import { executePreparedTool, prepareToolCall, preparedToolAdmission, repairToolName } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { admitEveryTool } from "../../../../../helpers/request-tool-surface.js";
import type { RuntimeTool, ToolResult } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { applyPatchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js";
import { editDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/edit.js";
import { searchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/search/search.js";
import { readDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/read/read.js";
import { processToolDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/process.js";
import { bashExecution, makeMockOps } from "../bash/_bash-fixtures.js";
import { makeContext } from "../_fixtures.js";

function stubTool(name: string): RuntimeTool {
  return {
    name,
    action: "file_read",
    description: `stub ${name}`,
    inputSchema: { type: "object", properties: {} },
    isConcurrencySafe: true,
    execute: async (): Promise<ToolResult> => ({ content: name, outcome: "ok" }),
  };
}

function toolMap(...names: string[]): Map<string, RuntimeTool> {
  return new Map(names.map((name) => [name, stubTool(name)]));
}

describe("repairToolName", () => {
  const tools = toolMap("todo", "browser_click", "bash", "a_b_c");

  it("normalizes spaces and hyphens in tool names", () => {
    expect(repairToolName("a b-c", tools)).toBe("a_b_c");
  });

  it("strips class-like tool suffixes, applied twice for double-tacked ones", () => {
    // Double-tacked class-like suffix shapes seen in the wild.
    expect(repairToolName("TodoTool_tool", tools)).toBe("todo");
    expect(repairToolName("BrowserClick_tool", tools)).toBe("browser_click");
  });

  it("trims XML protocol fragments leaked into the name field", () => {
    // The VolcEngine XML protocol leak shape seen in the wild.
    expect(repairToolName('bash" parameter="command" string="true', tools)).toBe("bash");
  });

  it("never repairs a missing external tool into a local file change or the reverse", () => {
    const mixed = toolMap("write", "apply_patch", "x.search");
    expect(repairToolName("x.write", mixed)).toBeNull();
    expect(repairToolName("db.apply_patch", mixed)).toBeNull();
    expect(repairToolName("search", mixed)).toBeNull();
    expect(repairToolName("x.serch", mixed)).toBe("x.search");
  });

  it("rejects ambiguous fuzzy matches and names outside the exposed set", () => {
    // Equidistant between two valid names: must NOT pick one arbitrarily.
    const ambiguous = toolMap("tool_ab", "tool_ba");
    expect(repairToolName("tool_aa", ambiguous)).toBeNull();
    expect(repairToolName("write", toolMap("read"))).toBeNull();
  });
});

describe("prepareToolCall name repair", () => {
  it("runs the repaired name and leaves an exact call unchanged", async () => {
    const tools = toolMap("bash", "read");
    const prepared = prepareToolCall({ id: "t1", name: "Bash", input: {} }, tools, admitEveryTool);
    expect(prepared.call).toMatchObject({ name: "bash", repairedFrom: "Bash" });
    expect(await executePreparedTool(prepared, makeContext())).toEqual({ content: "bash", outcome: "ok" });

    const untouched = { id: "t2", name: "read", input: {} };
    expect(prepareToolCall(untouched, tools, admitEveryTool).call).toBe(untouched);
  });

  it("prepareToolCall stamps input repairs on the call", () => {
    const wrapTools = new Map([[
      "fetch",
      {
        ...stubTool("fetch"),
        inputSchema: { type: "object", properties: { urls: { type: "array", items: { type: "string" } } } },
      },
    ]]);
    const prepared = prepareToolCall({ id: "t5", name: "fetch", input: { urls: "https://a.com" } }, wrapTools, admitEveryTool);
    expect(prepared.validationResult).toBeUndefined();
    expect(prepared.input).toEqual({ urls: ["https://a.com"] });
    expect(prepared.call.inputRepairs).toEqual([{ kind: "wrapped_in_array", path: "urls" }]);
  });

  it("prepareToolCall repairs the arguments real tools refused, and still refuses a key that could change meaning", async () => {
    const context = makeContext();
    const realTools = new Map<string, RuntimeTool>([["bash", createBashDefinition({ ...bashExecution(), operations: makeMockOps() })], ["edit", editDefinition], ["search", searchDefinition]]);

    const bash = prepareToolCall({ id: "r1", name: "bash", input: { command: "ls", timeout: null, windowsHide: true } }, realTools, admitEveryTool);
    await preparedToolAdmission(bash, context);
    expect(bash.validationResult).toBeUndefined();
    expect(bash.input).toEqual({ command: "ls" });
    expect(bash.call.inputRepairs).toEqual([{ kind: "dropped_null", path: "timeout" }, { kind: "dropped_key", path: "windowsHide" }]);

    const edit = prepareToolCall({ id: "r2", name: "edit", input: { file_path: "a.ts", old_text: "x", new_string: "y" } }, realTools, admitEveryTool);
    await preparedToolAdmission(edit, context);
    expect(edit.validationResult).toBeUndefined();
    expect(edit.input).toEqual({ path: "a.ts", edits: [{ old_string: "x", new_string: "y" }] });
    expect(edit.repairNotice).toBe("Note: `file_path` was read as `path`.\nNote: `old_text` was read as `old_string`.\nNote: `old_string`, `new_string` were read as the one entry of `edits`.");
    const replaceAll = prepareToolCall({ id: "r2b", name: "edit", input: { path: "a.ts", old_string: "x", new_string: "y", replace_all: "true" } }, realTools, admitEveryTool);
    await preparedToolAdmission(replaceAll, context);
    expect(replaceAll.validationResult).toBeUndefined();
    expect(replaceAll.input).toEqual({ path: "a.ts", edits: [{ old_string: "x", new_string: "y", replace_all: true }] });
    const batch = prepareToolCall({ id: "r2c", name: "edit", input: { file_path: "a.ts", edits: [{ old_text: "x", new_string: "y" }] } }, realTools, admitEveryTool);
    await preparedToolAdmission(batch, context);
    expect(batch.input).toEqual({ path: "a.ts", edits: [{ old_string: "x", new_string: "y" }] });
    expect(batch.call.inputRepairs).toEqual([
      { kind: "renamed_key", path: "path", from: "file_path" },
      { kind: "renamed_key", path: "edits.0.old_string", from: "old_text" },
    ]);

    const search = prepareToolCall({ id: "r3", name: "search", input: { pattern: "x", output_mode: "files_with_matches" } }, realTools, admitEveryTool);
    await preparedToolAdmission(search, context);
    expect(search.validationResult).toBeUndefined();
    expect(search.input).toEqual({ pattern: "x", output_mode: "matching_files" });

    // apply_patch takes raw patch text, so an escape in it stays as written.
    const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-const s = \"caf\\u00e9\";\n+const s = \"cafe\";\n*** End Patch";
    const applyPatch = prepareToolCall({ id: "r5", name: "apply_patch", input: { input: patch } }, new Map([["apply_patch", applyPatchDefinition]]), admitEveryTool);
    expect(applyPatch.input).toEqual({ input: patch });
    expect(applyPatch.call.inputRepairs).toBeUndefined();

    const unknown = prepareToolCall({ id: "r4", name: "search", input: { pattern: "x", respect_gitignore: true } }, realTools, admitEveryTool);
    await preparedToolAdmission(unknown, context);
    expect(unknown.validationResult?.content).toContain("An unexpected parameter `respect_gitignore` was provided");
  });

  it("reads a synonym that only one tool's units give a meaning as that tool's argument", () => {
    const process: RuntimeTool = { ...processToolDefinition(false, true), execute: async () => ({ content: "", outcome: "ok" }) };
    const realTools = new Map<string, RuntimeTool>([["bash", createBashDefinition({ ...bashExecution(), operations: makeMockOps() })], ["read", readDefinition], ["process", process], ["edit", editDefinition]]);
    const cases = [
      { name: "bash", input: { command: "sleep 1", timeout_seconds: 5 }, expected: { command: "sleep 1", timeout: 5 } },
      { name: "bash", input: { command: "sleep 1", timeoutSec: 5 }, expected: { command: "sleep 1", timeout: 5 } },
      { name: "read", input: { path: "a.ts", max_lines: 5 }, expected: { path: "a.ts", limit: 5 } },
      { name: "process", input: { action: "read_output", process_id: "p1", maxLines: 5 }, expected: { action: "read_output", process_id: "p1", limit: 5 } },
    ];
    for (const [index, { name, input, expected }] of cases.entries()) {
      const prepared = prepareToolCall({ id: `s${index}`, name, input }, realTools, admitEveryTool);
      expect(prepared.input).toEqual(expected);
    }
    // Another tool's synonym is no synonym here.
    const edit = prepareToolCall({ id: "s-edit", name: "edit", input: { path: "a.ts", old_string: "x", new_string: "y", timeout_seconds: 5 } }, realTools, admitEveryTool);
    expect(edit.input).toMatchObject({ timeout_seconds: 5 });
  });
});
