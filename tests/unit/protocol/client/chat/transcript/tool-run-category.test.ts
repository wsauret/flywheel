import { describe, expect, it } from "bun:test"
import { getToolDisplay } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { mergeableRead, readRowPath, toolRunCategoryFor } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"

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

  it("groups web searches, historical subagent calls and tools without an action", () => {
    expect(toolRunCategoryFor({ name: "web", action: "web_search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "subagent", action: "task_subagent" })).toBe("exec")
    expect(toolRunCategoryFor({ name: "mystery" })).toBe("exec")
  })

  it("stands changes and handoffs alone whether they run directly or inside a script", () => {
    for (const runCategoryOverride of [undefined, "execute"] as const) {
      expect(toolRunCategoryFor({ name: "bash", action: "shell_exec", declaresMutation: true, status: "pending", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "edit", action: "file_edit", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "write", fileChangeKind: "create", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "write", action: "file_write", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "handoff", action: getToolDisplay("handoff").action, runCategoryOverride })).toBeNull()
    }
  })

  it("lets the execute override and the script carrier win over the action", () => {
    expect(toolRunCategoryFor({ name: "read", action: "file_read", runCategoryOverride: "execute" })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code" })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code", action: "shell_exec" })).toBe("execute")
  })

  // PI-AGENT-131: a read of a short-form tool's contract runs nothing, so it explores whatever its tool is.
  it("folds a contract read under explore, also for the code tool and a bookkeeping tool", () => {
    expect(toolRunCategoryFor({ name: "code", action: "search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "memory", action: "search" })).toBe("explore")
  })
})

describe("mergeableRead", () => {
  it("is a read that names something", () => {
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "" }, status: "streaming" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Load Skill", detail: "" }, status: "completed" })).toBe(false)
    expect(mergeableRead({ action: "search", presentation: { name: "Search", detail: "x" }, status: "completed" })).toBe(false)
    expect(mergeableRead({ presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(false)
  })
})

describe("readRowPath", () => {
  it("reads the path of the file a read row linked, and none for a resource or another tool", () => {
    expect(readRowPath({ action: "file_read", linkUri: "file:///work/docs/My%20Notes.md" })).toBe("/work/docs/My Notes.md")
    expect(readRowPath({ action: "file_read", linkUri: "file:///C:/work/a.ts" })).toBe("C:/work/a.ts")
    expect(readRowPath({ action: "file_read" })).toBeUndefined()
    expect(readRowPath({ action: "search", linkUri: "file:///work/a.ts" })).toBeUndefined()
  })
})
