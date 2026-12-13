import { describe, expect, it } from "bun:test";
import { createSubagentTurnLog } from "../../../../../src/orchestration/modules/subagents/execution/result/work-log.js";

describe("subagent work log", () => {
  it("reports unfinished and historical calls without exposing commands or patch bodies", () => {
    const log = createSubagentTurnLog();
    log.recordToolUse("exec", "exec", { command: "echo hidden" });
    log.recordToolUse("patch", "apply_patch", { input: "private patch" });
    log.recordToolUse("replace", "replace", { files: ["private.sql"] });
    log.recordToolResult("patch", "interrupted");
    log.recordToolResult("exec", "ok");
    expect(log.appendTo("Failed")).toBe("Failed\n\nTool calls:\n- bash (done)\n- edit (interrupted)\n- replace (pending)");
  });

  it("keeps recent calls in order when an older result arrives late", () => {
    const log = createSubagentTurnLog();
    for (let index = 0; index < 100; index++) {
      log.recordToolUse(String(index), "read", { path: `file-${index}.ts` });
    }
    log.recordToolResult("0", "ok");
    log.recordToolResult("99", "error");
    const text = log.appendTo("Failed");
    expect(text).toContain("(88 earlier calls omitted)\n- read (pending): file-88.ts");
    expect(text.split("\n- ")).toHaveLength(13);
    expect(text).not.toContain("file-0.ts");
    expect(text).toEndWith("- read (pending): file-98.ts\n- read (error): file-99.ts");
  });
});
