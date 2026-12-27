import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { ToolAction } from "../../../../../../src/infra/definitions/workflow/workflow-types.js"
import { foldCallRows, readRowLabel, toolGroupSummaryParts, toolRunCategoryFor } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { closesToolStretch, foldTranscript, stretchKey, toolActivity, toolGroupView, waitsForProcessor, type TranscriptModel } from "../../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { rowHeadline, rowPresentation } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { OutputProjector } from "../../../../../../src/infra/substrate/output/projector/output-projector.js"
import { INITIALIZING_DESCRIPTION } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { MutationEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { reviewNoticeId } from "../../../../../../src/protocol/transcript/review-notice.js"
import { stretchNoticeEntry } from "../../../../../../src/protocol/transcript/notice-rows.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

type Status = FrontendToolEntry["status"]

function tool(id: string, name: string, action: ToolAction, timestamp: number, status: Status = "completed", detail = name): FrontendToolEntry {
  const base = { kind: "tool" as const, id, name, presentation: { name, detail }, timestamp, action }
  if (status === "error") return { ...base, status, errorMessage: "failed" }
  if (status === "blocked") return { ...base, status, statusMessage: "blocked" }
  return { ...base, status }
}
const read = (id: string, ts: number, path = `/p/${id}.ts`, status: Status = "completed"): FrontendToolEntry => ({ ...tool(id, "read", "file_read", ts, status, path), linkUri: `file://${path}` })
const search = (id: string, ts: number, status: Status = "completed") => tool(id, "search", "search", ts, status, "TODO in src")
const bash = (id: string, ts: number, status: Status = "completed", detail = "ls") => tool(id, "bash", "shell_exec", ts, status, detail)
const text = (id: string, ts: number): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: ts })
const user = (id: string, ts: number, pending = false, injected = false): Extract<FrontendOutputBlock, { kind: "userMessage" }> => ({ kind: "userMessage", id, content: id, timestamp: ts, pending, injected })
const thinking = (id: string, ts: number): FrontendOutputBlock => ({ kind: "thinking", id, content: "hmm", status: "completed", timestamp: ts })
const boundary = (id: string, ts: number): FrontendOutputBlock => ({ kind: "divider", id, label: "Review", timestamp: ts })
function agent(id: string, agentType: string, status: "active" | "completed" | "interrupted" | "error" = "completed"): FrontendOutputBlock {
  const base = { kind: "agentGroup" as const, containerKind: "subagent" as const, id, toolUseId: `tool-${id}`, label: agentType, description: id, agentType, children: [], totalToolCount: 0, timestamp: 1 }
  return status === "error" ? { ...base, status, failure: { title: "Subagent failed", message: "Request failed", guidance: "Retry." } } : { ...base, status }
}

const evidence = (counts: Partial<Pick<MutationEvidence, "applied" | "omissions" | "notApplied">>): MutationEvidence => ({
  version: 2, manifest: { version: 1, root: "0".repeat(64), bytes: 1, entries: 1 },
  applied: 0, retainedFiles: 0, omissions: 0, notApplied: 0, added: 0, modified: 0, removed: 0, addedLines: 0, removedLines: 0, conflictMarkers: 0, samples: [], ...counts,
})

/** The rows as a reader would list them: a stretch by its members' ids. */
function listing(model: TranscriptModel): string[] {
  return model.rows.map((row) => row.kind === "toolStretch" ? `stretch[${row.members.map((member) => member.kind === "tool" ? member.id : `~${member.id}`).join(",")}]` : `${row.kind}:${"id" in row ? row.id : ""}`)
}

describe("toolActivity", () => {
  it("keeps a completed launch live only while its managed process is active, even after narration resumes", () => {
    const entry = { ...bash("background", 1), background: true }
    expect(toolActivity(entry, { held: false, managed: true })).toEqual({ active: true, control: "stop" })
    const model = foldTranscript([entry, text("next", 2)], false)
    expect(model.rows[0]).toMatchObject({ kind: "toolStretch", status: "completed" })
    expect(listing(model)).toEqual(["stretch[background]", "text:next"])
    expect(toolActivity(entry, { held: false, managed: false })).toEqual({ active: false, control: undefined })
  })

  it("keeps unfinished calls active but offers Detach only for an authoritative held shell command", () => {
    for (const status of ["pending", "streaming"] as const) {
      const entry = bash("held", 1, status)
      expect(toolActivity(entry, { held: false, managed: false })).toEqual({ active: true, control: undefined })
      expect(toolActivity(entry, { held: true, managed: false })).toEqual({ active: true, control: "detach" })
    }
    // The exec registration of the shell is held the same way.
    expect(toolActivity(tool("held", "exec", "shell_exec", 1, "streaming"), { held: true, managed: false })).toEqual({ active: true, control: "detach" })
  })

  it("shows a processor wait only for an active command waiting on the processor", () => {
    const foreground = toolActivity(bash("foreground", 1, "pending"), { held: true, managed: false })
    const background = toolActivity(bash("background", 1), { held: false, managed: true })
    expect(waitsForProcessor(foreground, true)).toBe(true)
    expect(waitsForProcessor(background, true)).toBe(true)
    expect(waitsForProcessor(foreground, false)).toBe(false)
    // A finished command never waits, even before its status drops the id.
    expect(waitsForProcessor(toolActivity(bash("done", 1), { held: false, managed: false }), true)).toBe(false)
  })
})

describe("foldTranscript: stretches of tool work", () => {
  it("keeps received session messages in command activity with their native indices and no redirect", () => {
    for (const relation of ["child", "sibling", "other"] as const) {
      const incoming = { ...user("received", 2), from: { sessionId: "sender", name: "Sender", relation } }
      const next = { ...incoming, id: "next", timestamp: 3 }
      const model = foldTranscript([bash("before", 1), incoming, next, bash("after", 4)], false)
      expect(model.rows).toHaveLength(1)
      const stretch = model.rows[0]
      expect(stretch?.kind === "toolStretch" ? stretch.members : []).toEqual([bash("before", 1), incoming, next, bash("after", 4)])
      expect(stretch?.kind === "toolStretch" ? stretch.memberBlockIndices : []).toEqual([0, 1, 2, 3])
      expect(closesToolStretch(incoming)).toBe(false)
      const queued = { ...incoming, pending: true }
      const first = foldTranscript([queued], false)
      expect(first.pendingBlocks).toEqual([])
      expect(first.zeroHeightBlockIndices).toEqual([])
      expect(first.rows).toMatchObject([{ kind: "toolStretch", id: "userMessage:received", members: [queued] }])
      expect(listing(foldTranscript([bash("before", 1), queued, bash("after", 4)], false))).toEqual(["stretch[before,~received,after]"])
    }
    for (const control of [user("human", 2), { ...user("parent", 2), from: { sessionId: "parent", name: "Parent", relation: "parent" as const } }]) {
      const model = foldTranscript([bash("before", 1), control, bash("after", 3)], false)
      expect(model.rows.map(row => row.kind)).toEqual(["toolStretch", "userMessage", "toolStretch"])
      expect(closesToolStretch(control)).toBe(true)
      const queued = { ...control, pending: true }
      expect(foldTranscript([queued], false).pendingBlocks).toEqual([queued])
    }
  })
  it("keeps a learning review notice and a watch notice inside the open stretch and lets every other notice close it", () => {
    const review: FrontendOutputBlock = { kind: "system", id: reviewNoticeId("run-1"), message: "The learning review found nothing to save from this session.", timestamp: 2 }
    const created = { ...review, message: "Created skill: `x`." }
    const manual = { ...review, message: "The learning review finished. Created skills: `x`, `y`. Updated skill: `z`. Saved 1 memory entry. Recommended 2 skill changes." }
    for (const change of [created, manual]) {
      const model = foldTranscript([bash("before", 0), text("t0", 1), change, read("r1", 3)], false)
      expect(listing(model)).toEqual(["stretch[before]", "text:t0", `stretch[~${change.id},r1]`])
      expect(model.rows[2]).toMatchObject({ id: `system:${change.id}`, memberBlockIndices: [2, 3] })
      expect(toolGroupSummaryParts([change]).heading).toBe("Used 1 tool")
      expect(toolGroupSummaryParts([stretchNoticeEntry(change)]).heading).toBe("Used 1 tool")
      for (const member of [change, { ...stretchNoticeEntry(change), disclosureId: `system:${change.id}` }]) {
        expect(toolGroupView([member])({ closed: true, tailCanGrow: false })).toMatchObject({ single: true, rows: [member], earliestCall: 2 })
      }
    }
    expect(stretchNoticeEntry(manual).presentation).toEqual({ name: "Create Skill", detail: "x, y. Update Skill z. Saved 1 memory entry. Recommended 2 skill changes." })
    for (const message of [review.message, "The learning review could not finish. Run /learn to try again.", "The learning review finished. Recommended 1 skill change."]) {
      const report = { ...review, message }
      expect(listing(foldTranscript([report], false))).toEqual([`system:${report.id}`])
      expect(toolGroupSummaryParts([bash("before", 1), report]).heading).toBe("Ran a command")
    }
    const watch: FrontendOutputBlock = { kind: "system", id: "watch:p:42", message: "line", watch: { processId: "p", description: "tail", kind: "event" }, timestamp: 2 }
    for (const notice of [review, watch]) {
      const folded = foldTranscript([read("r1", 1), notice, bash("b1", 3), text("t1", 4)], false)
      expect(listing(folded)).toEqual([`stretch[r1,~${notice.id},b1]`, "text:t1"])
      expect(folded.rows[0]?.kind === "toolStretch" ? folded.rows[0].memberBlockIndices : []).toEqual([0, 1, 2])
      expect(closesToolStretch(notice)).toBe(false)
    }
    expect(listing(foldTranscript([text("t0", 1), review, read("r1", 3)], false))).toEqual(["text:t0", `system:${review.id}`, "stretch[r1]"])
    const script = { ...tool("s", "code", "shell_exec", 1), madeCalls: true as const }
    expect(listing(foldTranscript([script, review, text("done", 3)], false))).toEqual([`system:${review.id}`, "text:done"])
    const cut = foldTranscript([{ ...script, status: "interrupted" }, review, text("done", 3)], false)
    expect(cut.rows).toMatchObject([{ kind: "toolStretch", members: [], status: "interrupted" }, review, { kind: "text" }])
    expect(cut.sourceBlockIndices).toEqual([0, 1, 2])
    expect(cut.zeroHeightBlockIndices).toEqual([])
    expect(listing(foldTranscript([text("t0", 1), watch, read("r1", 3)], false))).toEqual(["text:t0", `stretch[~${watch.id},r1]`])
    for (const other of [{ ...created, id: "n1" }, { ...created, id: "n2", level: "error" as const }]) {
      expect(listing(foldTranscript([read("r1", 1), other, bash("b1", 3)], false))).toEqual(["stretch[r1]", `system:${other.id}`, "stretch[b1]"])
      expect(closesToolStretch(other)).toBe(true)
    }
  })

  it("ends the group at a visible thought or standalone tool, even inside a script", () => {
    for (const split of [
      thinking("th", 2),
      tool("edit", "edit", "file_edit", 2),
      { ...tool("write", "write", "file_write", 2), runCategoryOverride: "execute" as const },
      { ...bash("change", 2, "pending"), declaresMutation: true as const },
      { ...bash("person-shell:1", 2), background: true, personShell: { shell: "Bash" as const } },
      tool("handoff", "handoff", "handoff_write", 2, "completed", "Checks passed"),
      { ...tool("partial", "edit", "file_edit", 2, "error"), fileChangeKind: "patch" as const, mutationEvidence: evidence({ applied: 1, notApplied: 1 }) },
      { ...tool("omitted", "edit", "file_edit", 2, "error"), fileChangeKind: "patch" as const, mutationEvidence: evidence({ omissions: 1 }) },
      { ...bash("person-failed", 2, "error"), personShell: { shell: "Bash" as const } },
      { ...agent("started", "Explorer", "error"), linkUri: "flywheel://session/child", timestamp: 2 },
    ]) {
      const model = foldTranscript([read("r1", 1), split, search("s1", 3)], true)
      expect(model.rows).toMatchObject([{ kind: "toolStretch", endTimestamp: 2 }, split, { kind: "toolStretch", id: "tool:s1" }])
      expect(model.sourceBlockIndices).toEqual([0, 1, 2])
      expect(closesToolStretch(split, true)).toBe(true)
    }
    expect(closesToolStretch(thinking("hidden", 1), false)).toBe(false)
  })

  // PI-INTERACTION-224
  it("joins the calls around a failed call that changed no file and started no child", () => {
    const failures: FrontendOutputBlock[] = [
      { ...tool("edit", "edit", "file_edit", 2, "error"), fileChangeKind: "replace" },
      { ...tool("refused", "edit", "file_edit", 2, "error"), fileChangeKind: "patch", mutationEvidence: evidence({ notApplied: 2 }) },
      { ...tool("write", "write", "file_write", 2, "error"), fileChangeKind: "create" },
      { ...tool("nested", "write", "file_write", 2, "error"), runCategoryOverride: "execute" },
      tool("handoff", "handoff", "handoff_write", 2, "error"),
      tool("question", "ask_user", "ask_user", 2, "error"),
      agent("launch", "Explorer", "error"),
    ]
    for (const failure of failures) {
      const model = foldTranscript([bash("before", 1), failure, read("after", 3)], false)
      const id = "id" in failure ? failure.id : ""
      expect(listing(model)).toEqual([`stretch[before,${id},after]`])
      const [stretch] = model.rows
      if (stretch?.kind !== "toolStretch") throw new Error("expected a stretch")
      expect(stretch.memberBlockIndices).toEqual([0, 1, 2])
      expect(toolGroupSummaryParts(stretch.members)).toMatchObject({ heading: "1 command, 1 read, 1 tool", failed: 1 })
      expect(closesToolStretch(failure)).toBe(false)
      const alone = foldTranscript([failure], false).rows[0]
      expect(alone?.kind === "toolStretch" && toolGroupSummaryParts(alone.members)).toMatchObject({ heading: "Used 1 tool", failed: 1 })
    }
  })

  it("shows a refused launch as one failed call that names its subject and whole reason", () => {
    const failure = { title: "Workflow not started", message: "The workflow file is not valid.", guidance: "Retry later.", detail: "Line 3 has no brief." }
    const base = { kind: "agentGroup" as const, containerKind: "subagent" as const, id: "launch", toolUseId: "launch", label: "Explorer", description: "Find the loader", children: [], totalToolCount: 0, timestamp: 7, status: "error" as const, failure }
    const member = (block: FrontendOutputBlock) => {
      const row = foldTranscript([block], false).rows[0]
      return row?.kind === "toolStretch" ? row.members[0] : undefined
    }
    const entry = member(base)
    expect(entry).toMatchObject({
      kind: "tool", id: "launch", timestamp: 7, status: "error", presentation: { name: "Subagent", detail: "[Explorer] Find the loader" },
      errorMessage: failure.message, content: "The workflow file is not valid.\nLine 3 has no brief.",
    })
    // The terminal compares members by reference to keep a group mounted.
    expect(member(base)).toBe(entry!)
    const { detail: _detail, ...short } = failure
    expect(member({ ...base, failure: short })).toMatchObject({ content: failure.message })
    for (const [launch, presentation] of [
      [{ ...base, containerKind: "workflow" as const, label: "Port seven tasks", description: "" }, { name: "Workflow", detail: "Port seven tasks" }],
      [{ ...base, containerKind: "workflow" as const, label: "Workflow", description: "" }, { name: "Workflow", detail: "" }],
      [{ ...base, description: INITIALIZING_DESCRIPTION }, { name: "Subagent", detail: "[Explorer]" }],
      [{ ...base, label: "Subagent", description: INITIALIZING_DESCRIPTION }, { name: "Subagent", detail: "" }],
    ] as const) expect(member(launch)).toMatchObject({ presentation })
  })

  it("keeps a rendered key when a call that ran between two groups fails and joins them", () => {
    const failed = { ...tool("edit", "edit", "file_edit", 2, "error"), fileChangeKind: "replace" as const }
    const launch = agent("edit", "Explorer", "error")
    for (const [running, settled] of [[tool("edit", "edit", "file_edit", 2, "pending"), failed], [agent("edit", "Explorer", "active"), launch]] as const) {
      for (const before of [[bash("before", 1)], []]) {
        const keys = (block: FrontendOutputBlock, kept?: ReadonlySet<string>) =>
          foldTranscript([...before, block, read("after", 3)], false).rows.flatMap(row => row.kind === "toolStretch" ? [stretchKey(row, "tools", kept)] : [])
        const rendered = keys(running)
        expect(rendered).toEqual([...before.map(() => "tools:tool:before"), "tools:tool:after"])
        expect(keys(settled, new Set(rendered))).toEqual([rendered[0]!])
      }
    }
  })

  it("keeps a question at the prompt until it is answered or skipped, without hiding its explanation or a rejected call", () => {
    const context = text("why", 1)
    const question = { kind: "question" as const, toolUseId: "q", timestamp: 2, questions: [{ question: "Which?", choices: [{ kind: "option" as const, label: "Main" }], multiSelect: false }] }
    for (const pending of [tool("q", "ask_user", "ask_user", 2, "streaming"), question]) {
      const model = foldTranscript([context, pending], false)
      expect(model.rows).toEqual([context])
      expect(model.zeroHeightBlockIndices).toEqual([1])
      expect(model.pendingBlocks).toEqual([])
      expect(model.pendingQuestion).toBe(true)
    }
    for (const settled of [{ ...question, answers: { "Which?": "Main" } }, { ...question, cancelled: true }]) {
      const model = foldTranscript([context, settled], false)
      expect(model.rows).toEqual([context, settled])
      expect(model.pendingQuestion).toBe(false)
    }
    const rejected = tool("q", "ask_user", "ask_user", 2, "error")
    expect(foldTranscript([context, rejected], false)).toMatchObject({ rows: [context, { kind: "toolStretch", members: [rejected] }], pendingQuestion: false })
  })

  it("skips linked watch deliveries even when the command is on an earlier page", () => {
    const watch = { processId: "p", description: "tail", toolUseId: "cmd", kind: "event" as const, lineCount: 1 }
    const event = { kind: "system" as const, id: "watch:p:1", message: "line", watch, timestamp: 2 }
    const end = { ...event, id: "watch:p:end", message: "Exited", watch: { ...watch, kind: "end" as const }, timestamp: 5 }
    const model = foldTranscript([read("first", 1), event, read("last", 3), text("done", 4), end], false, { startBlockIndex: 30 })
    expect(listing(model)).toEqual(["stretch[first,last]", "text:done"])
    expect(model.sourceBlockIndices).toEqual([30, 33])
    expect(model.zeroHeightBlockIndices).toEqual([31, 32, 34])
  })

  it("keys a group by its script and keeps a code contract lookup visible", () => {
    const script = { ...tool("s", "code", "shell_exec", 1), madeCalls: true as const }
    const lookup = tool("lookup", "code", "search", 3)
    const blocks = [script, { ...bash("nested", 2), runCategoryOverride: "execute" as const }, lookup]
    const model = foldTranscript(blocks, false, { startBlockIndex: 20 })
    expect(model.rows).toMatchObject([{ id: "tool:s", scriptIds: ["tool:s"], memberBlockIndices: [21, 22] }])
    expect(model.sourceBlockIndices).toEqual([21])
    expect(model.zeroHeightBlockIndices).toEqual([20, 22])
    expect(listing(model)).toEqual(["stretch[nested,lookup]"])
  })

  it("gives a script a row once it continues in the background, in the group that held its calls already", () => {
    const script = { ...tool("s", "code", "shell_exec", 1), madeCalls: true as const }
    const background = { ...script, background: true }
    const held = foldTranscript([script, bash("nested", 2), text("done", 3)], false)
    const moved = foldTranscript([background, bash("nested", 2), text("done", 3)], false)
    expect([listing(held), listing(moved)]).toEqual([["stretch[nested]", "text:done"], ["stretch[s,nested]", "text:done"]])
    expect([held, moved].map((model) => model.rows[0]?.kind === "toolStretch" ? model.rows[0].id : undefined)).toEqual(["tool:s", "tool:s"])
    expect(toolActivity(background, { held: false, managed: true })).toEqual({ active: true, control: "stop" })
  })

  it("gives a script that ended in its call a row only when it failed or made no call, wherever its calls stand", () => {
    const calls: readonly FrontendOutputBlock[] = [{ ...bash("nested", 2), runCategoryOverride: "execute" }, { ...agent("child", "Explorer"), timestamp: 2 }]
    const script = (status: "completed" | "interrupted" | "error" | "pending" | "streaming", madeCalls: boolean) => ({ ...tool("s", "code", "shell_exec", 1, status), ...(madeCalls ? { madeCalls: true as const } : {}) })
    const rows = (blocks: readonly FrontendOutputBlock[]) => listing(foldTranscript(blocks, false))
    const done = text("done", 3)
    for (const status of ["completed", "interrupted", "error"] as const) expect(rows([script(status, false), done])).toEqual(["stretch[s]", "text:done"])
    expect(foldTranscript([script("interrupted", false), done], false).rows[0]).toMatchObject({ status: "interrupted" })
    for (const status of ["pending", "streaming"] as const) expect(rows([script(status, false), done])).toEqual(["text:done"])
    // An agent card names no script, and a window can end between a script and its first call.
    for (const after of [...calls.map(call => [call]), []]) {
      const others = rows([...after, done])
      expect(rows([script("completed", true), ...after, done])).toEqual(others)
      expect(rows([script("error", true), ...after, done])[0]).toStartWith("stretch[s")
    }
    const failed = foldTranscript([script("error", true), calls[0]!, done], false)
    expect(listing(failed)).toEqual(["stretch[s,nested]", "text:done"])
    // The group that the running script opened keeps its key when the row joins.
    for (const model of [failed, foldTranscript([script("pending", true), calls[0]!, done], false)]) expect(model.rows[0]).toMatchObject({ id: "tool:s" })
  })

  // PI-INTERACTION-200, PI-INTERACTION-054
  it("keeps the group that holds the last call of a running script at work between its calls", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" })
    const nested = (id: string, timestamp: number, name = "bash") => projector.apply({ type: "tool-input-complete", toolUseId: id, name, input: name === "bash" ? { command: id } : { path: "/workspace/x.txt", content: "1" }, timestamp, parentToolUseId: "code-1", nestedInCode: true })
    const settle = (id: string, timestamp: number) => projector.apply({ type: "tool-result", toolUseId: id, outcome: "ok", content: [{ type: "text", text: "done" }], source: "render", timestamp, ...(id === "code-1" ? {} : { parentToolUseId: "code-1" }) })
    const groups = (after: readonly FrontendOutputBlock[] = []) => foldTranscript([...projector.getBlocks(), ...after], false).rows.flatMap((row) => row.kind === "toolStretch" ? [`${row.members.map((member) => member.id).join(",")} ${row.status}`] : [])
    const message = user("steer", 9)

    projector.apply({ type: "tool-use", toolUseId: "code-1", name: "code", input: { input: "for (const id of ids) await tools.bash({ command: id })" }, timestamp: 1 })
    nested("code-1#1", 2)
    expect(groups()).toEqual(["code-1#1 active"])
    settle("code-1#1", 3)
    // No call runs now, and the script has not ended.
    expect(groups()).toEqual(["code-1#1 active"])
    // A message that the person sends to the running turn ends the group, and the next call still joins it.
    expect(groups([message])).toEqual(["code-1#1 active"])
    const working = toolGroupView(foldTranscript([...projector.getBlocks(), message], false).rows.flatMap((row) => row.kind === "toolStretch" ? row.members : []), true)
    expect(working({ closed: true, tailCanGrow: true })).toMatchObject({ active: true, open: true })
    nested("code-1#2", 4)
    settle("code-1#2", 5)
    // The script's own file change ends its first group, which gets no later call.
    nested("code-1#3", 6, "write")
    settle("code-1#3", 7)
    expect(groups()).toEqual(["code-1#1,code-1#2 completed"])
    nested("code-1#4", 8)
    settle("code-1#4", 9)
    expect(groups()).toEqual(["code-1#1,code-1#2 completed", "code-1#4 active"])
    settle("code-1", 10)
    expect(groups()).toEqual(["code-1#1,code-1#2 completed", "code-1#4 completed"])
  })

  it("shows a shell call once its command text or summary arrives, also when it continues a run of shell calls", () => {
    const waiting = foldTranscript([bash("b1", 1, "streaming", "")], false)
    expect(waiting.rows).toEqual([])
    expect(waiting.zeroHeightBlockIndices).toEqual([0])
    expect(listing(foldTranscript([bash("b1", 1, "streaming", "bun run test")], false))).toEqual(["stretch[b1]"])
    const afterShell = foldTranscript([bash("b1", 1), bash("b2", 2, "streaming", "")], false)
    expect(listing(afterShell)).toEqual(["stretch[b1]"])
    expect(afterShell.zeroHeightBlockIndices).toEqual([1])
    const afterRead = foldTranscript([read("r1", 1), bash("b2", 2, "streaming", "")], false)
    expect(listing(afterRead)).toEqual(["stretch[r1]"])
    expect(afterRead.zeroHeightBlockIndices).toEqual([1])
    const acrossSeam = foldTranscript([bash("b2", 2, "streaming", "")], false, { startBlockIndex: 1 })
    expect(acrossSeam.rows).toEqual([])
    expect(acrossSeam.zeroHeightBlockIndices).toEqual([1])
    expect(listing(foldTranscript([bash("b1", 1), bash("b2", 2, "streaming", "bun run test")], false))).toEqual(["stretch[b1,b2]"])
    const summarized = bash("b2", 2, "streaming", "")
    expect(listing(foldTranscript([bash("b1", 1), { ...summarized, presentation: { ...summarized.presentation, summary: "Run the unit tests" } }], false))).toEqual(["stretch[b1,b2]"])
  })

  /** Streams a bash call's JSON input a few units at a time after the settled
   *  calls `before`, and returns, after each delta, the streaming call as the
   *  fold shows it, or undefined while it defers it. */
  function streamedShellRows(input: { readonly [key: string]: unknown }, before: readonly FrontendToolEntry[] = []): (FrontendToolEntry | undefined)[] {
    const projector = new OutputProjector({ executionCwd: "/workspace" })
    projector.apply({ type: "tool-use", toolUseId: "b1", name: "bash", input: {}, timestamp: 1 })
    const json = JSON.stringify(input)
    const shown: (FrontendToolEntry | undefined)[] = []
    for (let at = 0; at < json.length; at += 3) {
      projector.apply({ type: "tool-input-delta", toolUseId: "b1", partialJson: json.slice(at, at + 3) })
      const members = foldTranscript([...before, ...projector.getBlocks()], false).rows.flatMap((row) => row.kind === "toolStretch" ? row.members : row.kind === "tool" ? [row] : [])
      shown.push(members.find((member): member is FrontendToolEntry => member.kind === "tool" && member.id === "b1"))
    }
    return shown
  }

  // PI-INTERACTION-062, PI-INTERACTION-198: a row appears in its final shape, headed by its summary, never its command.
  it("defers a streaming shell call until its shape is known, so a mutating call never shows as a plain command", () => {
    const summary = "Wait and append three Central sales rows"
    const input = { summary, mutates: true, command: "sleep 2\nprintf 'Central,1\\n' >> sales.csv" }
    // After a settled shell call, too: the streaming call never joins its run first.
    for (const before of [[], [bash("b0", 0)]]) {
      const shown = streamedShellRows(input, before)
      expect(shown[0]).toBeUndefined()
      expect(shown.every((row) => row === undefined || (row.declaresMutation === true && toolRunCategoryFor(row) === null))).toBe(true)
      const visible = shown.filter((row) => row !== undefined)
      expect(visible.length).toBeGreaterThan(0)
      expect(visible.every((row) => rowPresentation(row).name === "Edit" && rowHeadline(rowPresentation(row)) === summary)).toBe(true)
    }
  })

  it("groups a declared mutation as a command only after it ends without file changes", () => {
    const command = { ...bash("change", 1), declaresMutation: true as const, content: "nothing changed" }
    const managed = { ...command, background: true }
    expect(listing(foldTranscript([managed], false))).toEqual(["tool:change"])
    for (const settled of [command, { ...managed, endedAt: 5 }]) {
      expect(foldTranscript([settled], false).rows).toMatchObject([{ kind: "toolStretch", members: [settled] }])
      expect(toolGroupSummaryParts([settled]).heading).toBe("Ran a command")
    }
  })

  it("shows a summarized shell call without `mutates` as a shell row headed by its summary once its command begins", () => {
    const summary = "Check CI status for PR 5576"
    const command = "gh pr checks 5576"
    const json = JSON.stringify({ summary, command })
    const shown = streamedShellRows({ summary, command })
    const firstShown = shown.findIndex((row) => row !== undefined)
    // The delta that shows the row is the first one that reaches into the command's value.
    expect(Math.ceil((json.indexOf(command) + 1) / 3) - 1).toBe(firstShown)
    expect(shown.slice(firstShown).every((row) => row !== undefined && row.declaresMutation !== true && rowPresentation(row).name === "Bash" && rowHeadline(rowPresentation(row)) === summary)).toBe(true)
  })

  it("keeps a stretch across queued messages and hidden thoughts with absolute indices for its visible members", () => {
    const model = foldTranscript([read("r1", 1), user("q1", 2, true), thinking("th", 3), search("s1", 4), text("t1", 5)], false, { startBlockIndex: 20 })
    expect(listing(model)).toEqual(["stretch[r1,s1]", "text:t1"])
    expect(model.pendingBlocks.map((block) => block.id)).toEqual(["q1"])
    expect(model.sourceBlockIndices).toEqual([20, 24])
    expect(model.rows[0]?.kind === "toolStretch" ? model.rows[0].memberBlockIndices : []).toEqual([20, 23])
    expect(model.zeroHeightBlockIndices).toEqual([21, 22, 23])
  })

  it("folds a prefix and a suffix cut after a closing block exactly as the whole", () => {
    const blocks = [agent("phase-1", "implementer"), read("r1", 1), agent("refused", "implementer", "error"), text("t1", 2), bash("b1", 3), tool("e1", "edit", "file_edit", 3, "error"), thinking("th", 4), agent("phase-2", "implementer", "active"), text("t2", 5), read("r2", 6)]
    const whole = foldTranscript(blocks, true)
    for (const [index, block] of blocks.entries()) {
      if (!closesToolStretch(block, true)) continue
      const seam = index + 1
      const prefix = foldTranscript(blocks.slice(0, seam), true)
      const suffix = foldTranscript(blocks.slice(seam), true, { startBlockIndex: seam })
      expect([...prefix.rows, ...suffix.rows]).toEqual([...whole.rows])
      expect([...prefix.zeroHeightBlockIndices, ...suffix.zeroHeightBlockIndices]).toEqual([...whole.zeroHeightBlockIndices])
      expect([...prefix.sourceBlockIndices, ...suffix.sourceBlockIndices]).toEqual([...whole.sourceBlockIndices])
    }
  })
})

describe("work ends", () => {
  const background = (id: string, ts: number, endedAt?: number): FrontendToolEntry => ({ ...bash(id, ts), background: true, ...(endedAt === undefined ? {} : { endedAt }) })
  const stretchEnd = (blocks: FrontendOutputBlock[]): number | undefined => {
    const stretch = foldTranscript(blocks, false).rows[0]
    if (stretch?.kind !== "toolStretch") throw new Error("expected a stretch")
    return stretch.endTimestamp
  }

  it("ends a closed stretch at the later of the closing block and the last background end", () => {
    expect(stretchEnd([bash("f1", 1000), background("b1", 2000, 30_000), bash("f2", 3000), text("done", 40_000)])).toBe(40_000)
    expect(stretchEnd([bash("f1", 1000), background("b1", 2000, 30_000), background("b2", 3000, 20_000), text("done", 4000)])).toBe(30_000)
  })
  it("gives a stretch that nothing closed no end, even when a background command ended", () => {
    expect(stretchEnd([background("b1", 1000, 46_600), bash("f1", 2000, "pending")])).toBeUndefined()
  })
  it("uses the closing block when a background command has no recorded end", () => {
    expect(stretchEnd([background("b1", 1000), text("started", 1860)])).toBe(1860)
  })
})

it("keeps only explicit labeled dividers between work and narration", () => {
  const model = foldTranscript([bash("b", 1), text("result", 2), agent("child", "implementer"), text("more", 4), boundary("label", 5), text("done", 6)], false)
  expect(listing(model)).toEqual(["stretch[b]", "text:result", "agentGroup:child", "text:more", "divider:label", "text:done"])
  expect(model.rows[4]).toMatchObject({ label: "Review" })
})

describe("toolGroupView", () => {
  it("reads each process snapshot once across mounted groups", () => {
    for (const size of [3, 30]) {
      const groups = Array.from({ length: size }, (_, i) => toolGroupView([bash(`build-${i}`, i), read(`read-${i}`, i)]))
      for (const id of ["build-0", "build-1"]) {
        const source = countStateRequests({
          foreground: () => [id],
          background: () => Array.from({ length: size }, (_, i) => ({ id: `p-${i}`, toolUseId: `bg-${i}`, description: "Shell", startedAtMs: i })),
        })
        const processStatus = {
          get activeForegroundBashToolCallIds() { return source.reader.foreground() },
          get activeBackgroundCommands() { return source.reader.background() },
        }
        const running = groups.map(select => select({ closed: true, tailCanGrow: false, processStatus }).active)
        expect(running.indexOf(true)).toBe(id === "build-0" ? 0 : 1)
        expect(running.filter(Boolean)).toHaveLength(1)
        expect(source.take()).toHaveLength(2)
      }
    }
  })

  it("shows every call between calls without pulsing, and respects heading choices", () => {
    const members = [bash("old", 1), search("s", 2), read("a", 3), read("b", 4), read("c", 5), bash("b1", 6), bash("b2", 7)]
    const growing = { closed: false, tailCanGrow: true }
    const select = toolGroupView(members)
    expect(select(growing)).toMatchObject({ open: true, active: false, rows: members, tally: { heading: "3 commands, 3 reads, 1 search" } })
    expect(select({ ...growing, choice: false })).toMatchObject({ open: false, rows: [] })
    for (const finished of [{ ...growing, closed: true }, { ...growing, tailCanGrow: false }]) {
      expect(select(finished)).toMatchObject({ open: false, rows: [] })
      expect(select({ ...finished, choice: true })).toMatchObject({ open: true, rows: members })
    }
  })

  it("keeps managed commands live past a boundary, even when manually collapsed, and counts a settled failure before disclosure", () => {
    const members = [bash("build", 1, "error")]
    const closed = { closed: true, tailCanGrow: false }
    const processStatus = { activeBackgroundCommands: [{ id: "process", toolUseId: "build", description: "Shell", startedAtMs: 100 }], activeForegroundBashToolCallIds: [] }
    const running = [bash("build", 1)]
    const select = toolGroupView(running)
    expect(select({ ...closed, processStatus })).toMatchObject({ active: true, open: true, rows: running, tally: { commands: 1 } })
    expect(select({ ...closed, processStatus, choice: false })).toMatchObject({ active: true, open: false, rows: [], tally: { commands: 1, heading: "1 command" } })
    expect(toolGroupView([bash("build", 1, "pending"), bash("other", 2, "error")])({ ...closed, processStatus }).tally).toMatchObject({ heading: "2 commands", outcome: "(1 failed)", compactOutcome: "" })
    expect(toolGroupView([tool("one", "memory", "ui_meta", 1, "pending")])(closed).tally.heading).toBe("1 tool")
    for (const status of ["pending", "completed"] as const) {
      const mixed = toolGroupView([bash("build", 1, "pending"), tool("one", "memory", "ui_meta", 2, status)])
      expect(mixed(closed).tally).toMatchObject({ heading: "1 command, 1 tool", outcome: "" })
    }
    const stopped = toolGroupView([bash("one", 1, "error"), bash("two", 2, "interrupted")])
    expect(stopped(closed).tally).toMatchObject({ outcome: "(1 failed, 1 interrupted)", compactOutcome: "(1 interrupted)" })
    const settled = toolGroupView(members)
    expect(settled(closed)).toMatchObject({ active: false, single: true, rows: members, tally: { heading: "Ran a command", failed: 1 } })
    expect(settled({ ...closed, choice: true })).toMatchObject({ open: true, rows: members })
    expect(settled({ closed: false, tailCanGrow: true }).open).toBe(true)
    expect(toolGroupView([read("a", 1), read("b", 2)])(closed).open).toBe(false)
  })

  it("keeps a notice between reads in place, without counting it as a call", () => {
    const watch = { kind: "system" as const, id: "watch:p:42", message: "line", watch: { processId: "p", description: "tail", kind: "event" as const }, timestamp: 2 }
    const members = [read("a", 1), watch, read("b", 3)]
    expect(toolGroupView(members)({ closed: true, tailCanGrow: false, choice: true }).rows).toEqual(members)
    const entry = stretchNoticeEntry(watch)
    const closed = { closed: true, tailCanGrow: false }
    const command = bash("b", 3, "error")
    for (const pair of [[watch, command], [command, entry]]) {
      const select = toolGroupView(pair)
      expect(select(closed)).toMatchObject({ open: false, rows: [] })
      expect(select({ ...closed, choice: true }).rows).toEqual(pair)
    }
    expect(toolGroupSummaryParts([entry]).heading).toBe("1 watch update")
    expect(toolGroupSummaryParts([entry, bash("b", 3)]).heading).toBe("Ran a command")
  })
})

describe("foldCallRows", () => {
  it("merges two or more consecutive reads by one tool into a row naming each file by its basename", () => {
    const rows = foldCallRows([read("r1", 100, "/p/a.ts:1-8"), read("r2", 110, "C:\\src\\b.ts:15+"), search("s1", 120), read("r3", 130, "/p/c.ts")])
    expect(rows.map((row) => row.kind)).toEqual(["callLine", "tool", "tool"])
    const merged = rows[0]
    if (merged?.kind !== "callLine") throw new Error("expected a merged read run")
    expect(merged.presentation).toEqual({ name: "read", detail: "a.ts, b.ts" })
    expect(merged.status).toBe("completed")
    expect(merged.members.map((member) => member.id)).toEqual(["r1", "r2"])
    expect(merged.members.map(readRowLabel)).toEqual(["a.ts:1-8", "b.ts:15+"])
    expect(merged.id).toBe("tool:r1")
  })
  it("keeps a resource read whole, merges only reads that name something, and never merges across tools", () => {
    const skill = tool("k1", "skill", "file_read", 100, "completed", "ship/guide")
    const unnamed = tool("k2", "skill", "file_read", 110, "completed", "")
    const file = read("r1", 120)
    const lookup = tool("r3", "read", "search", 140)
    const last = read("r4", 150)
    const rows = foldCallRows([unnamed, skill, { ...skill, id: "k3", presentation: { name: "skill", detail: "uat" } }, file, lookup, last])
    expect(rows).toEqual([unnamed, expect.objectContaining({ kind: "callLine", presentation: { name: "skill", detail: "ship/guide, uat" } }), file, lookup, last])
  })
  it("is active while a member still runs and carries the first error", () => {
    const active = foldCallRows([read("r1", 100, "/p/a.ts"), read("r2", 110, "/p/b.ts", "pending")])
    expect(active[0]?.kind === "callLine" ? active[0].status : undefined).toBe("active")
    const failed = foldCallRows([read("r1", 100, "/p/a.ts", "error"), read("r2", 110, "/p/b.ts")])
    expect(failed[0]).toMatchObject({ kind: "callLine", status: "error", errorMessage: "failed", failures: "(1 failed)" })
  })
  it("folds an eager read before its filename arrives", () => {
    const eager: FrontendToolEntry = { ...tool("r3", "read", "file_read", 120, "streaming", "") }
    const rows = foldCallRows([read("r1", 100, "/p/a.ts"), read("r2", 110, "/p/b.ts"), eager])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: "callLine", status: "active", presentation: { detail: "a.ts, b.ts, " } })
  })
})
