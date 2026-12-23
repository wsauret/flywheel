import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { applyOutputDelta, buildBlockIndex, type MutableOutputView } from "../../../../../../src/protocol/client/chat/transcript/transcript-delta.js"

function child(id: string, status: "pending" | "streaming" | "completed" | "interrupted" = "completed"): FrontendToolEntry {
  return { kind: "tool", id, name: "read", action: "file_read", presentation: { name: "Read", detail: `${id}.ts` }, status, timestamp: 1 }
}

function agentGroup(children: FrontendToolEntry[], totalToolCount: number, status: "active" | "completed" | "error" = "active"): FrontendOutputBlock {
  const base = {
    kind: "agentGroup" as const,
    containerKind: "subagent" as const,
    id: "agent-1",
    toolUseId: "tu-agent-1",
    label: "Explorer",
    description: "Searching",
    children,
    totalToolCount,
    timestamp: 1,
  }
  return status === "error"
    ? { ...base, status, failure: { title: "Subagent failed", message: "Request failed", guidance: "Retry." } }
    : { ...base, status }
}

describe("applyOutputDelta block placement", () => {
  it("merges an active tail without settling older children, then settles them when the group ends", () => {
    const resident = agentGroup([child("c0", "pending"), child("c1", "pending")], 2)
    const view: MutableOutputView = { blocks: [agentGroup([], 0)], streamingToolText: {} }
    const blockIndex = buildBlockIndex(view.blocks)
    expect(applyOutputDelta(view, { blocks: [{ kind: "upsert", index: 0, blockId: "tool:agent-1", block: resident }] }, blockIndex)).toBe(true)
    expect(view.blocks).toEqual([resident])

    const incoming = agentGroup([child("c1", "completed"), child("c2")], 3)
    const ok = applyOutputDelta(view, { blocks: [{ kind: "upsert", index: 0, blockId: "tool:agent-1", block: incoming }] }, blockIndex)

    expect(ok).toBe(true)
    const merged = view.blocks[0]
    if (merged?.kind !== "agentGroup") throw new Error("expected agent group")
    expect(merged.children.map((item) => item.id)).toEqual(["c0", "c1", "c2"])
    expect(merged.children.map(item => item.status)).toEqual(["pending", "completed", "completed"])
    expect(merged.totalToolCount).toBe(3)

    const completed = agentGroup([child("c2")], 3, "completed")
    expect(applyOutputDelta(view, { blocks: [{ kind: "upsert", index: 0, blockId: "tool:agent-1", block: completed }] }, blockIndex)).toBe(true)
    expect(view.blocks[0]).toMatchObject({ children: [child("c0"), child("c1"), child("c2")] })
  })

  it("re-homes displaced identities and refreshes a redelivered insert in place", () => {
    // The interrupting user-message shape: a block lands mid-list and every
    // later block shifts up one slot. The wire ships ONE insert; the splice
    // re-homes the displaced identities in the index map.
    const shifted: MutableOutputView["blocks"][number] = { kind: "userMessage", id: "m1", content: "steer", timestamp: 1, pending: true, injected: false }
    const inserted: MutableOutputView["blocks"][number] = { kind: "text", id: "t2", content: "tool output", timestamp: 2 }
    const view: MutableOutputView = { blocks: [shifted], streamingToolText: {} }
    const blockIndex = buildBlockIndex(view.blocks)
    const ok = applyOutputDelta(view, { blocks: [
      { kind: "insert", index: 0, blockId: "text:t2", block: inserted },
    ] }, blockIndex)
    expect(ok).toBe(true)
    expect(view.blocks.map((block) => "id" in block ? block.id : "")).toEqual(["t2", "m1"])
    const refreshed = { ...inserted, content: "refreshed" }
    expect(applyOutputDelta(view, { blocks: [
      { kind: "insert", index: 0, blockId: "text:t2", block: refreshed },
    ] }, blockIndex)).toBe(true)
    expect(view.blocks).toEqual([refreshed, shifted])
    expect(blockIndex.get("text:t2")).toBe(0)
    expect(blockIndex.get("userMessage:m1")).toBe(1)
  })

  it("fails an insert whose coordinate falls outside the resident window", () => {
    // Inserts land in the live tail region, which a seeded window contains; a
    // below-window or past-end coordinate is a coordinate-space disagreement.
    const view: MutableOutputView = { blocks: [{ kind: "text", id: "t1", content: "x", timestamp: 1 }], streamingToolText: {} }
    const blockIndex = buildBlockIndex(view.blocks)
    const inserted: MutableOutputView["blocks"][number] = { kind: "text", id: "t2", content: "y", timestamp: 2 }
    expect(applyOutputDelta(view, { blocks: [{ kind: "insert", index: 5, blockId: "text:t2", block: inserted }] }, blockIndex, 10)).toBe(false)
    expect(applyOutputDelta(view, { blocks: [{ kind: "insert", index: 13, blockId: "text:t2", block: inserted }] }, blockIndex, 10)).toBe(false)
  })

  it("rejects an identity rewrite unless a structural truncate clears the resident block", () => {
    const view: MutableOutputView = { blocks: [{ kind: "text", id: "t1", content: "x", timestamp: 1 }], streamingToolText: {} }
    const blockIndex = buildBlockIndex(view.blocks)
    const replacement = { kind: "text" as const, id: "t2", content: "y", timestamp: 2 }
    const blocks = [{ kind: "upsert" as const, index: 0, blockId: "text:t2", block: replacement }]
    expect(applyOutputDelta(view, { blocks }, blockIndex)).toBe(false)
    expect(applyOutputDelta(view, { truncateTo: 0, blocks }, blockIndex)).toBe(true)
    expect(view.blocks).toEqual([replacement])
  })

  it("applies the question that replaces a streaming ask_user row as an in-place upsert", () => {
    // The runtime swaps the provisional tool row for the question at the same
    // index with a bare upsert. Both key to tool:<toolUseId>, so the resident
    // row refreshes instead of tripping the coordinate-drift verdict (which
    // blanked the transcript behind every question).
    const provisional: FrontendToolEntry = { kind: "tool", id: "ask-1", name: "ask_user", action: "ask_user", presentation: { name: "Ask User", detail: "" }, status: "streaming", timestamp: 1 }
    const view: MutableOutputView = { blocks: [{ kind: "text", id: "t1", content: "x", timestamp: 1 }, provisional], streamingToolText: {} }
    const blockIndex = buildBlockIndex(view.blocks)
    const question: FrontendOutputBlock = { kind: "question", toolUseId: "ask-1", questions: [], timestamp: 2 }
    expect(applyOutputDelta(view, { blocks: [{ kind: "upsert", index: 1, blockId: "tool:ask-1", block: question }] }, blockIndex)).toBe(true)
    expect(view.blocks[1]).toEqual(question)
    expect(blockIndex.get("tool:ask-1")).toBe(1)
    expect(blockIndex.size).toBe(2)
  })

})

describe("applyOutputDelta block edits", () => {
  const streamingBash = (detail: string): FrontendToolEntry => ({ kind: "tool", id: "call-1", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail }, status: "streaming", timestamp: 1 })

  it("appends to a tool detail and reports the replacement", () => {
    const edited: MutableOutputView = { blocks: [streamingBash("cat <<EOF")], streamingToolText: {} }
    const replaced: string[] = []
    expect(applyOutputDelta(edited, { blocks: [{ kind: "edit", index: 0, blockId: "tool:call-1", edits: [{ kind: "append", path: ["presentation", "detail"], offset: 9, text: "\nhello" }] }] }, buildBlockIndex(edited.blocks), 0, (localIndex, _prior, _next, appended) => { replaced.push(`${localIndex}:${appended}`) })).toBe(true)
    expect(edited.blocks).toEqual([streamingBash("cat <<EOF\nhello")])
    expect(replaced).toEqual(["0:"])
  })

  it("an edit against another base is rejected as a divergence", () => {
    const view: MutableOutputView = { blocks: [streamingBash("ls")], streamingToolText: {} }
    let reason: string | undefined
    expect(applyOutputDelta(view, { blocks: [{ kind: "edit", index: 0, blockId: "tool:call-1", edits: [{ kind: "append", path: ["presentation", "detail"], offset: 9, text: "x" }] }] }, buildBlockIndex(view.blocks), 0, undefined, (failure) => { reason = failure.reason })).toBe(false)
    expect(reason).toBe("edit-rejected")
  })

  it("an edit before the resident window is skipped, and one to a block the window lacks is rejected", () => {
    const view: MutableOutputView = { blocks: [streamingBash("ls")], streamingToolText: {} }
    const edit = (index: number) => ({ blocks: [{ kind: "edit" as const, index, blockId: "tool:older", edits: [{ kind: "assign" as const, path: ["status"], value: "completed" }] }] })
    expect(applyOutputDelta(view, edit(3), buildBlockIndex(view.blocks), 10)).toBe(true)
    expect(view.blocks).toEqual([streamingBash("ls")])
    let reason: string | undefined
    expect(applyOutputDelta(view, edit(10), buildBlockIndex(view.blocks), 10, undefined, (failure) => { reason = failure.reason })).toBe(false)
    expect(reason).toBe("edit-missing-block")
  })

  it("an edit after a read that ran ahead past an unpublished insert applies by block id", () => {
    const inserted: FrontendOutputBlock = { kind: "text", id: "t-ahead", content: "read ahead", timestamp: 1 }
    const view: MutableOutputView = { blocks: [inserted, streamingBash("ls")], streamingToolText: {} }
    expect(applyOutputDelta(view, { blocks: [{ kind: "edit", index: 0, blockId: "tool:call-1", edits: [{ kind: "append", path: ["presentation", "detail"], offset: 2, text: " -la" }] }] }, buildBlockIndex(view.blocks))).toBe(true)
    expect(view.blocks).toEqual([inserted, streamingBash("ls -la")])
  })

  it("an edit whose result has an invalid shape is rejected", () => {
    const view: MutableOutputView = { blocks: [streamingBash("ls")], streamingToolText: {} }
    let reason: string | undefined
    expect(applyOutputDelta(view, { blocks: [{ kind: "edit", index: 0, blockId: "tool:call-1", edits: [{ kind: "assign", path: ["status"], value: "exploded" }] }] }, buildBlockIndex(view.blocks), 0, undefined, (failure) => { reason = failure.reason })).toBe(false)
    expect(reason).toBe("edit-invalid-shape")
    expect(view.blocks).toEqual([streamingBash("ls")])
  })
})

describe("proposed file body deltas", () => {
  it("extends a resident entry by an append edit and keeps untouched entries by identity", () => {
    const other = { content: "other" }
    const view: MutableOutputView = { blocks: [], streamingToolText: { w: { content: "ab", filetype: "ts" }, o: other } }
    const before = view.streamingToolText
    const delta = { blocks: [], streamingToolTextOps: [{ toolUseId: "w", kind: "edit" as const, edits: [{ kind: "append" as const, path: ["content"], offset: 2, text: "cd" }] }] }
    expect(applyOutputDelta(view, delta, new Map())).toBe(true)
    expect(view.streamingToolText).not.toBe(before)
    expect(view.streamingToolText.w).toEqual({ content: "abcd", filetype: "ts" })
    expect(view.streamingToolText.o).toBe(other)
    const applied = view.streamingToolText
    expect(applyOutputDelta(view, delta, new Map())).toBe(true)
    expect(view.streamingToolText).toBe(applied)
  })

  it("rejects a text append to a proposal", () => {
    const proposal: MutableOutputView = { blocks: [], streamingToolText: { w: { proposedDiff: { files: [], unavailable: "malformed" } } } }
    expect(applyOutputDelta(proposal, { blocks: [], streamingToolTextOps: [{ toolUseId: "w", kind: "edit" as const, edits: [{ kind: "append" as const, path: ["content"], offset: 0, text: "x" }] }] }, new Map())).toBe(false)
  })

})
