import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { ToolAction } from "../../../../../src/infra/definitions/workflow/workflow-types.js"
import type { TranscriptWindow } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { terminalTranscript, visibleBlockIdentity, type ToolRun, type VisibleBlock } from "../../../../../src/tui/transcript/output-blocks/visible-output-blocks.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"

/** The action the runtime puts on the wire for each fixture tool. */
function actionOf(name: string): ToolAction | undefined {
  switch (name) {
    case "read": case "skill": return "file_read"
    case "search": return "search"
    case "list": return "list"
    case "bash": return "shell_exec"
    case "message_session": case "papercut_log": return "ui_meta"
    case "Edit": return "file_write"
    default: return undefined
  }
}
const tool = (name: string, timestamp: number, over: Partial<Pick<FrontendToolEntry, "id" | "presentation" | "runCategoryOverride" | "invocationBody">> = {}): FrontendToolEntry => {
  const action = actionOf(name)
  return { kind: "tool", id: `${name}-${timestamp}`, name, presentation: { name, detail: name }, status: "completed", timestamp, ...(action === undefined ? {} : { action }), ...over }
}
const streaming = (name: string, timestamp: number, id: string, detail: string): FrontendToolEntry => ({ ...tool(name, timestamp, { id, presentation: { name, detail } }), status: "streaming" })
const text = (content: string, timestamp: number): FrontendOutputBlock => ({ kind: "text", id: `text:${timestamp}`, content, timestamp })
const thinking = (content: string, timestamp: number): FrontendOutputBlock => ({ kind: "thinking", id: `thinking:${timestamp}`, content, status: "completed", timestamp })

const window = (startBlockIndex: number): TranscriptWindow => ({ startBlockIndex })
const rows = (blocks: readonly FrontendOutputBlock[], showThinking = false, at?: TranscriptWindow) => terminalTranscript(blocks, showThinking, at).timelineBlocks
function run(row: VisibleBlock | undefined): ToolRun {
  if (row?.kind !== "toolRun") throw new Error("expected a tool run")
  return row
}

describe("terminal presentation: runs", () => {
  it("groups sent and received messages between shell calls in one run without losing disclosure identity or images", () => {
    const images = [{ mediaType: "image/png", data: "iVBORw0KGgo=" }]
    // The client hydrates the images of a message onto its row (`presentBlock`).
    const presented = { kind: "userMessage" as const, id: "received", content: "Use main.ts", timestamp: 2, pending: false, injected: false, imageCount: 1, from: { sessionId: "sender", name: "Sender", relation: "sibling" as const }, images }
    const incoming: FrontendOutputBlock = presented
    const result = terminalTranscript([tool("bash", 1), incoming, tool("message_session", 3), tool("bash", 4)], false)
    expect(result.timelineBlocks).toHaveLength(1)
    expect(run(result.timelineBlocks[0]).children.map(child => child.id)).toEqual(["bash-1", "received", "message_session-3", "bash-4"])
    expect(run(result.timelineBlocks[0]).children[1]).toMatchObject({ disclosureId: "userMessage:received", imageCount: 1, images })
    expect(result.timelineBlockIndices).toEqual([0])
    expect(result.zeroHeightBlockIndices).toEqual([1, 2, 3])
  })
  it("folds reads, searches, and commands into one run and splits it at a call that joins no run", () => {
    const runsOf = (blocks: readonly FrontendOutputBlock[]) => rows(blocks).map((row) => row.kind === "toolRun" ? `run:${row.children.map((child) => child.name).join(",")}` : row.kind)
    expect(runsOf([tool("read", 1), tool("search", 2), tool("bash", 3), tool("Edit", 4), tool("bash", 5), tool("list", 6)])).toEqual(["run:read,search,bash", "tool", "run:bash,list"])
    expect(runsOf([tool("read", 1), tool("code", 2), tool("mcp.call", 3, { runCategoryOverride: "execute" }), tool("bash", 4)])).toEqual(["run:read,mcp.call,bash"])
  })

  it("yields the same grouping and group ids on a window as on the sliced full transcript", () => {
    const blocks = [tool("read", 10), tool("search", 11), text("done one", 20), tool("bash", 30), tool("bash", 31), text("done two", 40)]
    const full = rows(blocks)
    const fullExec = full.find((row) => row.kind === "toolRun" && row.children[0]?.name === "bash")
    const windowed = rows(blocks.slice(3, 6), false, window(3))
    expect(windowed.map((row) => row.kind)).toEqual(["toolRun", "text"])
    expect(run(windowed[0]).id).toBe(run(fullExec).id)
    const rebased = rows(blocks.slice(3, 6), false, window(50))
    expect(run(rebased[0]).id).toBe(run(fullExec).id)
  })

  it("gives disjoint windows with the same firstTimestamp distinct group ids", () => {
    const a = run(rows([tool("read", 100), tool("search", 100)], false, window(0))[0])
    const b = run(rows([tool("read", 100, { id: "another-read" }), tool("search", 100, { id: "another-search" })], false, window(50))[0])
    expect(a.id).not.toBe(b.id)
  })

  it("waits to show an exec command until it is renderable, also when it continues a visible run", () => {
    const waiting = terminalTranscript([streaming("bash", 1, "bash-1", "")], false)
    expect(waiting.timelineBlocks).toEqual([])
    expect(waiting.zeroHeightBlockIndices).toEqual([0])
    const ready = terminalTranscript([streaming("bash", 1, "bash-1", "bun run test")], false)
    expect(ready.timelineBlocks).toMatchObject([{ kind: "toolRun", children: [{ id: "bash-1" }] }])
    expect(ready.zeroHeightBlockIndices).toEqual([])
    const continued = terminalTranscript([tool("bash", 1, { id: "bash-1", presentation: { name: "Bash", detail: "bun run test" } }), streaming("bash", 2, "bash-2", "")], false)
    expect(continued.timelineBlocks).toMatchObject([{ kind: "toolRun", children: [{ id: "bash-1" }] }])
    expect(run(continued.timelineBlocks[0]).children).toHaveLength(1)
    expect(continued.zeroHeightBlockIndices).toEqual([1])
  })

  it("hides code rows and folds their nested rows into one run", () => {
    const nested = tool("linear.get_issue", 2, { runCategoryOverride: "execute" })
    const projected = terminalTranscript([tool("code", 1), nested, tool("code", 3), tool("read", 4, { runCategoryOverride: "execute" })], false)
    expect(projected.timelineBlocks).toHaveLength(1)
    expect(run(projected.timelineBlocks[0]).children.map((child) => child.name)).toEqual(["linear.get_issue", "read"])
    expect(projected.zeroHeightBlockIndices).toEqual([0, 2, 3])
  })

  it("hides a failed script entirely; the error lives in the durable fact, not the transcript", () => {
    const failed: FrontendToolEntry = { ...tool("code", 3), status: "error", errorMessage: "script failed" }
    const projected = terminalTranscript([tool("read", 2, { runCategoryOverride: "execute" }), failed], false)
    expect(run(projected.timelineBlocks[0]).children.map((child) => [child.name, child.status])).toEqual([["read", "completed"]])
    expect(projected.zeroHeightBlockIndices).toEqual([1])
  })

  it("gives a linked watch notice zero height inside a run and after a message", () => {
    const event = {
      kind: "system" as const, id: "watch:p:1", message: "first", timestamp: 1,
      watch: { kind: "event" as const, processId: "p", toolUseId: "call", description: "tail log" },
    }
    const end = { ...event, id: "watch:p:end", message: "Stopped", watch: { ...event.watch, kind: "end" as const } }
    const transcript = terminalTranscript([
      { ...tool("bash", 0, { id: "call" }), watchCommand: { processId: "p", lineCount: 1, outcome: "Stopped" } },
      event,
      text("After", 2),
      end,
    ], false)
    expect(transcript.timelineBlocks.map(block => block.kind)).toEqual(["toolRun", "text"])
    expect(transcript.zeroHeightBlockIndices).toEqual([1, 3])
    expect(run(rows([tool("bash", 0), event])[0]).children).toHaveLength(1)
  })

  it("keeps watch notices in order and starts a new run after an edit or message", () => {
    const event: FrontendOutputBlock = { kind: "system", id: "watch:p:42", message: "ERROR one", timestamp: 2, watch: { processId: "p", description: "tail -f app.log", kind: "event" } }
    const ended: FrontendOutputBlock = { kind: "system", id: "watch:p:end", message: "The watched command exited with code 0 after 2m. It delivered 4 events.\npartial", timestamp: 3,
      watch: { processId: "p", description: "tail -f app.log", summary: "Follow the app log", kind: "end" } }
    const result = terminalTranscript([tool("bash", 1), event, ended, tool("bash", 4)], false)
    expect(result.timelineBlocks).toHaveLength(1)
    expect(run(result.timelineBlocks[0]).children).toMatchObject([
      { id: "bash-1" },
      { disclosureId: "system:watch:p:42", presentation: { name: "Watch", detail: "tail -f app.log" }, content: "ERROR one" },
      { disclosureId: "system:watch:p:end", presentation: { name: "Watch", detail: "Follow the app log · ended" }, content: "The watched command exited with code 0 after 2m. It delivered 4 events.\npartial" },
      { id: "bash-4" },
    ])
    expect(result.zeroHeightBlockIndices).toEqual([1, 2, 3])
    for (const boundary of [tool("Edit", 1), text("started", 1)]) {
      const followUp = terminalTranscript([boundary, event, ended, tool("bash", 4)], false)
      expect(followUp.timelineBlocks).toMatchObject([boundary, { kind: "toolRun", children: [
        { disclosureId: "system:watch:p:42" }, { disclosureId: "system:watch:p:end" }, { id: "bash-4" },
      ] }])
      expect(followUp.timelineBlockIndices).toEqual([0, 1])
      expect(followUp.zeroHeightBlockIndices).toEqual([2, 3])
    }
    expect(rows([event, text("done", 3), ended])).toMatchObject([
      { kind: "toolRun", closed: true, children: [{ id: event.id }] },
      { kind: "text" },
      { kind: "toolRun", closed: false, children: [{ id: ended.id }] },
    ])
  })

  it("groups a papercut row with the shell calls around it", () => {
    const papercut = tool("papercut_log", 2, { presentation: { name: "Papercut", detail: "The compact observation" }, invocationBody: { content: "The compact observation", filetype: "text", presentation: "disclosure" } })
    expect(rows([tool("bash", 1), papercut, tool("bash", 3)], undefined)).toMatchObject([{ kind: "toolRun", children: [{ id: "bash-1" }, papercut, { id: "bash-3" }] }])
  })

  it("retains the interruption without showing the script as a tool", () => {
    const interrupted: FrontendToolEntry = { ...tool("code", 1), status: "interrupted" }
    const projected = rows([interrupted, tool("read", 2, { runCategoryOverride: "execute" })])
    expect(run(projected[0]).children.map(child => child.name)).toEqual(["read"])
    expect(run(rows([interrupted])[0])).toMatchObject({ status: "paused", children: [] })
  })

})

describe("terminal presentation: thoughts", () => {
  it("filters hidden thinking before deriving runs, and keeps visible thinking as a row that splits them", () => {
    expect(rows([tool("read", 1), thinking("reasoning", 2), tool("search", 3)], false)).toMatchObject([{ kind: "toolRun", children: [{ name: "read" }, { name: "search" }] }])
    const visible = rows([tool("read", 1), thinking("reasoning", 2), tool("search", 3)], true)
    expect(visible.map((row) => row.kind)).toEqual(["toolRun", "thinking", "toolRun"])
    expect(visible[0]).toMatchObject({ kind: "toolRun", children: [{ name: "read" }] })
    expect(visible[2]).toMatchObject({ kind: "toolRun", children: [{ name: "search" }] })
  })

  it("closes a run at a visible thought but not a hidden one", () => {
    const blocks = [tool("read", 10), thinking("reasoning", 20)]
    expect(run(rows(blocks, false)[0]).closed).toBe(false)
    expect(run(rows(blocks, true)[0]).closed).toBe(true)
  })

  it("closes even an active run at an edit without changing its row identity or closing the next run", () => {
    const command = streaming("bash", 0, "build", "bun run build")
    const before = run(rows([command])[0])
    const after = rows([command, tool("Edit", 0), tool("read", 1)])
    expect(before.closed).toBe(false)
    expect(run(after[0])).toMatchObject({ status: "active", closed: true })
    expect(visibleBlockIdentity(run(after[0]))).toBe(visibleBlockIdentity(before))
    expect(run(after[2]).closed).toBe(false)
  })

})

describe("tool run identity across re-presentations", () => {
  it("reuses unchanged received messages but refreshes their changed content", () => {
    const incoming: FrontendOutputBlock = { kind: "userMessage", id: "received", content: "First", timestamp: 1, pending: false, injected: false, from: { sessionId: "sender", name: "Sender", relation: "sibling" } }
    const shell = tool("bash", 2)
    const first = rows([incoming, shell])[0]
    expect(rows([incoming, shell])[0]).toBe(first!)
    const changed = rows([{ ...incoming, content: "Second" }, shell])[0]
    expect(changed).not.toBe(first!)
    expect(run(changed).children[0]?.invocationBody?.content).toBe("Second")
  })
  it("returns the same run object when it is unchanged, so streaming flushes do not re-render headers", () => {
    const blocks = [tool("read", 10), tool("search", 11), text("after", 20)]
    const first = rows(blocks)[0]
    expect(first?.kind).toBe("toolRun")
    expect(rows(blocks)[0]).toBe(first!)
  })

  it("makes a fresh run when a child's status changes or the run grows", () => {
    const read = tool("read", 10)
    const running: FrontendToolEntry = { ...tool("search", 11), status: "streaming" }
    const before = run(rows([read, running])[0])
    expect(before.status).toBe("active")
    const settled = run(rows([read, tool("search", 11)])[0])
    expect(settled).not.toBe(before)
    expect(settled.status).toBe("completed")
    const grown = run(rows([read, tool("search", 11), tool("list", 12)])[0])
    expect(grown).not.toBe(settled)
    expect(grown.children).toHaveLength(3)
  })
})

describe("terminal presentation preserves the shared model", () => {
  const user = (id: string, ts: number, pending = false): FrontendOutputBlock => ({ kind: "userMessage", id, content: id, timestamp: ts, pending, injected: false })
  const agent = (id: string, status: "active" | "completed"): FrontendOutputBlock => ({ kind: "agentGroup", containerKind: "subagent", id, toolUseId: `tool-${id}`, label: "implementer", description: id, agentType: "implementer", children: [], totalToolCount: 0, timestamp: 1, status })
  const script: FrontendToolEntry = { ...tool("code", 15), status: "interrupted" }
  const blocks: FrontendOutputBlock[] = [
    user("ask", 1), thinking("th0", 2), tool("read", 3), tool("read", 4), tool("search", 5), tool("bash", 6), tool("Edit", 7),
    thinking("th1", 8), tool("bash", 9), text("t1", 10), agent("phase-1", "completed"), tool("bash", 12), text("t2", 13),
    agent("phase-2", "active"), script, tool("mcp.call", 16, { runCategoryOverride: "execute" }), text("done", 17), user("follow-up", 18), user("q", 19, true),
  ]
  for (const showThinking of [false, true]) {
    it(`shows every row and call of the model in order, at the same source indices (thinking ${showThinking ? "shown" : "hidden"})`, () => {
      const terminal = terminalTranscript(blocks, showThinking)
      const model = terminal.model
      const modelContent = model.rows.flatMap((row) => row.kind === "toolStretch" ? row.members.map(blockIdentity) : [blockIdentity(row)])
      const terminalContent = terminal.timelineBlocks.flatMap((row) => row.kind === "toolRun" ? row.children.map(blockIdentity) : [visibleBlockIdentity(row)])
      expect(terminalContent).toEqual(modelContent)
      expect(terminal.timelineBlockIndices).toEqual(model.sourceBlockIndices)
      expect(terminal.zeroHeightBlockIndices).toEqual(model.zeroHeightBlockIndices)
      // Every block the model hid stays hidden, and every call a run absorbed is accounted for once.
      expect(terminal.zeroHeightBlockIndices.length + terminal.timelineBlocks.length).toBe(blocks.length)
    })
  }
})
