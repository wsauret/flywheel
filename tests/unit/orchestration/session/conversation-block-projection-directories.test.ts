import { expect, it } from "bun:test"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { MessageEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types"
import { branchBlocks } from "../../../helpers/branch-blocks"

const CWD = resolve("/scratch/project")
const WORKTREE = resolve("/scratch/worktree")

/** Chains `messages` into one branch. */
function branch(messages: readonly MessageEntry["message"][]): MessageEntry[] {
  return messages.map((message, index) => ({ id: `e${index}`, parentId: index === 0 ? null : `e${index - 1}`, timestamp: "2026-12-04T00:00:00.000Z", kind: "message", message }))
}

const call = (id: string, name = "read"): MessageEntry["message"] => ({ kind: "assistant", content: [{ type: "tool_use", id, name, input: { path: name === "read" ? "a.ts" : WORKTREE } }] })
const result = (id: string, executionDirectory?: string): MessageEntry["message"] => ({ kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "ok" }], ...(executionDirectory ? { executionDirectory } : {}) })
const readLinks = (messages: readonly MessageEntry["message"][]) => branchBlocks(branch(messages), { executionCwd: CWD }).flatMap((block) => block.kind === "tool" && block.name === "read" ? [[block.linkUri, block.executionCwd]] : [])
// Each row carries its own directory, which clients open and group its paths in.
const readIn = (directory: string) => [pathToFileURL(resolve(directory, "a.ts")).href, directory]
const [before, after] = [readIn(CWD), readIn(WORKTREE)]

it("resolves each call against the directory in effect when it ran", () => {
  expect(readLinks([call("r1"), result("r1"), call("move", "change_directory"), result("move", WORKTREE), call("r2"), result("r2")])).toEqual([before, after])
})

it("keeps the directory of a call whose result is recorded after a move", () => {
  expect(readLinks([call("r1"), call("move", "change_directory"), result("move", WORKTREE), result("r1")])).toEqual([before])
})
