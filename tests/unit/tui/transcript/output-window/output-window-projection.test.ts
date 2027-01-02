import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { TranscriptSnapshot } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import { createTranscriptWindowProjector, insetRow, targetTimelineRow } from "../../../../../src/tui/transcript/output-window/output-window-projection.js"
import { toolRunDisclosureKey, visibleBlockIdentity } from "../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"

function text(id: string, content: string, timestamp = 1): FrontendOutputBlock {
  return { kind: "text", id, content, timestamp }
}

function tool(id: string, timestamp: number): FrontendToolEntry {
  return { kind: "tool", id, name: "read", action: "file_read", presentation: { name: "Read", detail: id }, status: "completed", timestamp }
}

function pendingMessage(id: string): FrontendOutputBlock {
  return { kind: "userMessage", id, content: id, timestamp: 1, pending: true, injected: false }
}

function agent(id: string, agentType: string, status: "active" | "completed" = "completed"): FrontendOutputBlock {
  return { kind: "agentGroup", containerKind: "subagent", id, toolUseId: `tool-${id}`, label: agentType, description: id, agentType, status, children: [], totalToolCount: 0, timestamp: 1 }
}

function snapshotOf(blocks: readonly FrontendOutputBlock[], seedEpoch = 1, startBlockIndex = 0): TranscriptSnapshot {
  return {
    status: { kind: "complete" },
    source: { kind: "live" },
    totalBlocks: startBlockIndex + blocks.length,
    window: {
      startBlockIndex: blocks.length > 0 ? startBlockIndex : null,
      endBlockIndex: blocks.length > 0 ? startBlockIndex + blocks.length - 1 : null,
      hasBefore: startBlockIndex > 0,
      hasAfter: false,
      estimatedRows: blocks.length,
      contentBytes: 0,
    },
    heightEstimates: [],
    blocks,
    generation: 1,
    seedEpoch,
  }
}

function mixedBlocks(): FrontendOutputBlock[] {
  return [
    text("t0", "hello", 100),
    tool("r1", 110),
    tool("r2", 120),
    text("t1", "after run", 200),
    pendingMessage("q1"),
    text("t2", "more prose", 300),
    tool("r3", 310),
  ]
}

describe("createTranscriptWindowProjector (transcript prefix cache)", () => {
  it("maps search hits to the user row, grouped command row or first reply row", () => {
    const blocks: FrontendOutputBlock[] = [
      { kind: "userMessage", id: "user-entry", content: "zanzibar", timestamp: 1, pending: false, injected: false },
      { ...tool("command-a", 2), name: "bash", action: "shell_exec" },
      { ...tool("command-b", 3), name: "bash", action: "shell_exec" },
      text("reply-entry:1", "first part", 4),
      text("reply-entry:2", "second part", 5),
    ]
    const projection = createTranscriptWindowProjector()(snapshotOf(blocks, 1, 10), false)

    expect(targetTimelineRow(projection, "user-entry")?.blockIndex).toBe(10)
    expect(targetTimelineRow(projection, "command-b")?.blockIndex).toBe(11)
    expect(targetTimelineRow(projection, "reply-entry")?.blockIndex).toBe(13)
  })
  it("splits the group below an inset in the settled prefix and in the live tail, and keeps the key of the first part", () => {
    const project = createTranscriptWindowProjector()
    const blocks = [tool("a", 1), tool("b", 2), text("t1", "one", 3), text("t2", "two", 4), text("t3", "three", 5), tool("c", 6), tool("d", 7)]
    const members = (breakAfter?: string) => project(snapshotOf(blocks), false, breakAfter).timelineBlocks.map((row) => row.kind === "toolRun" ? row.children.map(({ id }) => id).join("+") : visibleBlockIdentity(row))
    const [whole] = project(snapshotOf(blocks), false).timelineBlocks

    expect(members("tool:a")).toEqual(["a", "b", "text:t1", "text:t2", "text:t3", "c+d"])
    expect(project(snapshotOf(blocks), false, "tool:a").timelineBlocks[0]).toMatchObject({ id: whole?.kind === "toolRun" ? whole.id : "" })
    expect(members("tool:c")).toEqual(["a+b", "text:t1", "text:t2", "text:t3", "c", "d"])
    expect(members()).toEqual(["a+b", "text:t1", "text:t2", "text:t3", "c+d"])
  })
  it("places an inset below the row that holds or precedes its block, and above the first row without one", () => {
    const project = createTranscriptWindowProjector()
    const thought: FrontendOutputBlock = { kind: "thinking", id: "h", content: "hm", status: "completed", timestamp: 1 }
    const projection = project(snapshotOf([thought, text("t1", "one"), thought, tool("a", 2), tool("b", 3)], 1, 10), false)
    expect([9, 10, 11, 12, 14].map((index) => insetRow(projection, index))).toEqual([
      { blockIndex: 11, side: "above" }, { blockIndex: 11, side: "above" }, { blockIndex: 11, side: "below" }, { blockIndex: 11, side: "below" }, { blockIndex: 13, side: "below" },
    ])
    expect(insetRow(project(snapshotOf([thought]), false), 0)).toBeUndefined()
  })
  it("reuses settled rows as a growing tool run closes and enters the prefix", () => {
    const project = createTranscriptWindowProjector()
    const blocks = mixedBlocks()
    const first = project(snapshotOf(blocks), false)
    expect(first.timelineBlocks.at(-1)).toMatchObject({ kind: "toolRun", closed: false })

    // The live tail grows: identical prefix block objects, new tail blocks.
    const grown = [...blocks, tool("r4", 320), text("t3", "tail paragraph", 400)]
    const second = project(snapshotOf(grown), false)
    expect(second.timelineBlockIndices).toEqual([0, 1, 3, 5, 6, 8])
    expect(second.zeroHeightBlockIndices).toEqual([2, 4, 7])
    expect(second.pendingBlocks.map(block => block.id)).toEqual(["q1"])

    // The settled prefix (everything up to the second-to-last terminator) was
    // reused by object identity -- the reference property that makes the per-flush
    // cost O(volatile suffix).
    for (let i = 0; i < first.timelineBlocks.length - 2; i += 1) {
      expect(second.timelineBlocks[i]).toBe(first.timelineBlocks[i]!)
    }

    const third = project(snapshotOf([...grown, text("t4", "again", 500)]), false)
    expect(third.timelineBlocks[4]).toMatchObject({
      kind: "toolRun", closed: true, children: [{ id: "r3" }, { id: "r4" }],
    })
    expect(third.timelineBlockIndices).toEqual([0, 1, 3, 5, 6, 8, 9])
    expect(third.zeroHeightBlockIndices).toEqual([2, 4, 7])
  })

  it("reuses indices for streaming text but replaces zero-height indices when a message queues", () => {
    const project = createTranscriptWindowProjector()
    const blocks = mixedBlocks()
    const before = project(snapshotOf(blocks), false)
    const streamed = [...blocks.slice(0, -1), text("t3", "streaming", 400)]
    const first = project(snapshotOf(streamed), false)
    const updated = [...streamed.slice(0, -1), text("t3", "streaming more", 400)]
    const second = project(snapshotOf(updated), false)
    // The live tail's text moved, so its row object differs, but every index
    // and pending list is the same instance the caches key on.
    expect(second.zeroHeightBlockIndices).toBe(first.zeroHeightBlockIndices)
    expect(second.timelineBlockIndices).toBe(first.timelineBlockIndices)
    expect(second.pendingBlocks).toBe(first.pendingBlocks)
    expect(second.timelineBlocks).not.toBe(first.timelineBlocks)
    expect(before.zeroHeightBlockIndices).not.toBe(first.zeroHeightBlockIndices)

    const queued = project(snapshotOf([...updated, pendingMessage("q2")]), false)
    expect(queued.zeroHeightBlockIndices).not.toBe(second.zeroHeightBlockIndices)
    expect(queued.zeroHeightBlockIndices).toEqual([2, 4, 7])
    expect(queued.pendingBlocks.map(block => block.id)).toEqual(["q1", "q2"])
  })

  it("keeps the groups on either side of visible thoughts distinct across cache growth", () => {
    const project = createTranscriptWindowProjector()
    const initial = [
      agent("phase-1", "implementer"),
      agent("parallel", "implementer"),
      agent("review", "reviewer-code-quality"),
      tool("parent-check", 100),
    ]
    project(snapshotOf(initial), true)

    const grown = [
      ...initial,
      { kind: "thinking", id: "th", status: "completed", timestamp: 150, content: "reasoning" } as const,
      tool("parent-review", 200),
      text("narration", "parent narration", 300),
      agent("phase-3", "implementer", "active"),
      text("tail", "tail", 400),
    ]
    const incremental = project(snapshotOf(grown), true)
    expect(incremental.timelineBlocks.slice(3, 7).map(block => block.kind)).toEqual(["toolRun", "thinking", "toolRun", "text"])
    expect(project(snapshotOf(grown), false).timelineBlocks.slice(3, 5).map(block => block.kind)).toEqual(["toolRun", "text"])
  })

  it("a replaced prefix block object drops the cache and re-projects correctly", () => {
    const project = createTranscriptWindowProjector()
    const blocks = mixedBlocks()
    project(snapshotOf([...blocks, text("t3", "tail", 400), text("t4", "more", 500)]), false)

    // Replace an early block (identity change, e.g. a delta upsert): the
    // projection must reflect it, never a stale cached prefix.
    const replaced = [text("t0", "hello EDITED", 100), ...blocks.slice(1), text("t3", "tail", 400), text("t4", "more", 500)]
    const result = project(snapshotOf(replaced), false)
    const firstRow = result.timelineBlocks[0]
    if (firstRow?.kind !== "text") throw new Error("expected a text row")
    expect(firstRow.content).toBe("hello EDITED")
  })

  it("a seedEpoch bump invalidates the cache even when block identities are unchanged", () => {
    // Solid's reconcile can mutate a block IN PLACE under a stable identity
    // (seed paths); the epoch is the signal identity scans cannot provide.
    const project = createTranscriptWindowProjector()
    const blocks = [...mixedBlocks(), text("t3", "tail", 400), text("t4", "more", 500)]
    const before = project(snapshotOf(blocks, 1), false)
    expect(before.pendingBlocks).toHaveLength(1)

    // Simulate an in-place merge: the SAME object's pending flag flips.
    const q1 = blocks[4]
    if (q1?.kind !== "userMessage") throw new Error("expected the pending message")
    Object.assign(q1, { pending: false })

    const after = project(snapshotOf(blocks, 2), false)
    expect(after.pendingBlocks).toHaveLength(0)
    expect(after.timelineBlockIndices).toEqual([0, 1, 3, 4, 5, 6, 7, 8])
    expect(after.timelineBlocks[3]).toMatchObject({ kind: "userMessage", id: "q1" })
  })

  it("keeps the open group's key when older scripts and calls join, even after it enters the settled prefix", () => {
    const project = createTranscriptWindowProjector()
    const calls = [tool("child", 3), tool("last", 4), text("answer", "Done", 5)]
    const script = { ...tool("script", 2), name: "code", action: "shell_exec" as const }
    const paged = [tool("older", 1), script, ...calls]
    const keys = (blocks: FrontendOutputBlock[], start: number, index: number) => {
      const view = project(snapshotOf(blocks, 1, start), false)
      const row = view.timelineBlocks[0]
      if (row?.kind !== "toolRun") throw new Error("expected the visible group")
      expect(view.timelineBlockIndices.slice(0, 2)).toEqual([index, 4])
      return [visibleBlockIdentity(row), toolRunDisclosureKey(row)]
    }
    const original = keys(calls, 2, 2)
    expect(keys([script, ...calls], 1, 2)).toEqual(original)
    expect(keys(paged, 0, 0)).toEqual(original)
    expect(keys([...paged, text("next", "Next", 6)], 0, 0)).toEqual(original)
  })
})
