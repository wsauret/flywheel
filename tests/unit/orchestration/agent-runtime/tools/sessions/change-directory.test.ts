import { describe, expect, it } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { changeDirectoryTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/change-directory"
import type { DispatchedToolContext } from "../../../../../../src/orchestration/agent-runtime/tools/types"
import { temporaryDirectories } from "../../../../../helpers/directories"
import { makeContext } from "../_fixtures"

const tempDir = temporaryDirectories()

function context(executionCwd: string, calls: number): DispatchedToolContext {
  return makeContext({ executionCwd, sessionId: "s1", messageCallCount: () => calls })
}

describe("change_directory", () => {
  it("moves to an existing directory named relative to the current one", async () => {
    const root = realpathSync(tempDir("change-directory-"))
    mkdirSync(join(root, "worktree"))
    const result = await changeDirectoryTool.execute({ path: "worktree" }, context(root, 1))
    expect(result.outcome).toBe("ok")
    expect(result.executionDirectory).toBe(join(root, "worktree"))
  })

  it("refuses a move that shares its message with another call, and names why", async () => {
    const root = realpathSync(tempDir("change-directory-"))
    mkdirSync(join(root, "worktree"))
    const result = await changeDirectoryTool.execute({ path: "worktree" }, context(root, 2))
    expect(result.outcome).toBe("error")
    expect(result.executionDirectory).toBeUndefined()
    expect(String(result.content)).toContain("must be the only tool call of its message")
  })

  it("refuses a missing target, a file, and a name that only matches once trimmed", async () => {
    const root = realpathSync(tempDir("change-directory-"))
    writeFileSync(join(root, "file"), "x")
    mkdirSync(join(root, "worktree"))
    for (const path of ["missing", "file", "worktree "]) {
      const result = await changeDirectoryTool.execute({ path }, context(root, 1))
      expect(result.outcome).toBe("error")
      expect(result.executionDirectory).toBeUndefined()
    }
  })
})
