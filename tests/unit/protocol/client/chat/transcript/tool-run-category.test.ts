import { describe, expect, it } from "bun:test"
import { contractReadRow, getToolDisplay, resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { foldReadRuns, mergeableRead, readRowLabel, readRowPath, toolRunCategoryFor } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { ToolInput } from "../../../../../../src/infra/substrate/output/tools/detail-helpers.js"

describe("toolRunCategoryFor", () => {
  it("folds reads, listings, and searches into explore and shell, bookkeeping, and benchmark calls into exec", () => {
    expect(toolRunCategoryFor({ name: "read", action: "file_read" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "list", action: "list" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "search", action: "search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "bash", action: "shell_exec" })).toBe("exec")
    for (const name of ["message_session", "note_write", "memory", "skill_manage", "papercut_log", "process", "benchmark"]) {
      expect(toolRunCategoryFor({ name, action: getToolDisplay(name).action })).toBe("exec")
    }
  })

  it("groups web searches, historical subagent calls and unknown tools", () => {
    expect(toolRunCategoryFor({ name: "web", action: "web_search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "subagent", action: "task_subagent" })).toBe("exec")
    expect(toolRunCategoryFor({ name: "mystery", action: getToolDisplay("mystery").action })).toBe("exec")
  })

  it("stands changes and handoffs alone whether they run directly or inside a script", () => {
    for (const runCategoryOverride of [undefined, "execute"] as const) {
      expect(toolRunCategoryFor({ name: "bash", action: "shell_exec", declaresMutation: true, status: "pending", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "edit", action: "file_edit", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "skill_manage", action: getToolDisplay("skill_manage").action, fileChangeKind: "create", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "write", action: "file_write", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "handoff", action: getToolDisplay("handoff").action, runCategoryOverride })).toBeNull()
    }
  })

  it("lets the execute override and the script carrier win over the action", () => {
    expect(toolRunCategoryFor({ name: "read", action: "file_read", runCategoryOverride: "execute" })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code", action: getToolDisplay("code").action })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code", action: "shell_exec" })).toBe("execute")
  })

  // PI-AGENT-131: a read of a short-form tool's contract runs nothing, so it explores whatever its tool is.
  it("folds a contract read under explore, also for the code tool and a bookkeeping tool", () => {
    expect(toolRunCategoryFor({ name: "code", action: "search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "memory", action: "search" })).toBe("explore")
  })
})

describe("mergeableRead", () => {
  function call(name: string, input: ToolInput): FrontendToolEntry {
    return {
      kind: "tool", id: `${name}:${JSON.stringify(input)}`, timestamp: 1, status: "completed", name,
      action: getToolDisplay(name).action, ...resolveToolRowPresentation(name, input, "/work"),
    }
  }

  it("groups by the read operation, even when actions or tool names coincide", () => {
    const resource = { ...call("skill", { action: "resource", skill_id: "dev", path: "ref/example.md", offset: 20 }), linkUri: "file:///work/ref/example.md" }
    const rows = foldReadRuns([
      call("skill", { action: "load", skill_id: "dev" }), call("skill", { action: "load", skill_id: "docs" }),
      resource, call("skill", { action: "resource", skill_id: "dev", path: "b.md" }),
      call("checkpoint_read", {}), call("checkpoint_read", { section: "nextStep" }),
      call("note_read", { path: "a.md" }), call("note_read", { path: "b.md" }),
      call("recall", {}), call("recall", { from: 5 }), call("recall", { action: "read", expand: [7] }),
      { ...call("code", {}), ...contractReadRow("code") }, { ...call("list", {}), ...contractReadRow("list") },
      call("read", { path: "src/a.ts:1-5" }), { ...call("read", { path: "src/a.ts", offset: 6 }), runCategoryOverride: "execute" },
    ])
    expect(rows.map(row => row.kind === "readRun" ? row.presentation.detail : null)).toEqual([
      "dev, docs", "example.md, b.md", "Overview, Next step", "a.md, b.md",
      "recent history, from 5, expand 7", "code tool contract, list tool contract", "a.ts, a.ts",
    ])
    expect(readRowPath(resource)).toBeUndefined()
    expect(readRowLabel(resource)).toBe("dev/ref/example.md | offset 20")
  })

  it("does not merge list, search, bookkeeping or execution calls", () => {
    for (const entry of [
      call("skill", { action: "list", query: "dev" }), call("skill", { action: "child-run", skill_id: "dev" }),
      call("recall", { action: "list" }), call("recall", { scope: "project" }), call("recall", { query: "recent history" }),
      call("checkpoint_replace", { section: "nextStep" }), call("code", {}), call("mcp__server__read", { path: "src/a" }),
    ]) expect(mergeableRead(entry)).toBe(false)
  })

  it("is a read that names something", () => {
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "" }, status: "streaming" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Load Skill", detail: "" }, status: "completed" })).toBe(false)
    expect(mergeableRead({ action: "search", presentation: { name: "Search", detail: "" }, status: "streaming" })).toBe(false)
    expect(mergeableRead({ presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(false)
  })
})

describe("readRowPath", () => {
  it("reads the path of the file a read row linked, and none for a resource or another tool", () => {
    expect(readRowPath({ action: "file_read", linkUri: "file:///work/docs/My%20Notes.md" })).toBe("/work/docs/My Notes.md")
    expect(readRowPath({ action: "file_read", linkUri: "file:///C:/work/a.ts" })).toBe("C:/work/a.ts")
    expect(readRowPath({ action: "file_read", linkUri: "file:///C:/work/a.ts:5-9,11+2:raw" })).toBe("C:/work/a.ts")
    expect(readRowPath({ action: "file_read" })).toBeUndefined()
    expect(readRowPath({ action: "search", linkUri: "file:///work/a.ts" })).toBeUndefined()
  })
})
