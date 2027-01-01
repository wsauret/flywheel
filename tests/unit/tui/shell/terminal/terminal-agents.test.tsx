import { describe, expect, it } from "bun:test"
import { backgroundCursor, type BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { questionCursor } from "../../../../../src/protocol/session/question-protocol-types.js"
import { workspaceDomainCursor } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { question } from "../question/question-dock-fixture.js"
import { resolvedTheme, sameColor, spanColor } from "../../components/composer/frame/prompt-border-fixtures.js"
import { IDLE, click, terminals, waitUntil } from "./_terminal-shell-fixtures.js"

const terminal = terminals()

describe("the count of working agents", () => {
  const agent = (id: string, status: BackgroundWorkRow["status"], fields: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow =>
    ({ id, kind: "subagent", title: `Agent ${id}`, status, startedAtMs: 1, cardToolUseId: id, target: { kind: "session", sessionId: id }, ...fields })
  const command: BackgroundWorkRow = { id: "server", kind: "command", title: "Dev server", status: "running", startedAtMs: 2, cardToolUseId: "server" }
  const border = (t: Awaited<ReturnType<typeof terminal>>) => t.screen().split("\n").find(line => line.startsWith("╰"))
  const top = (t: Awaited<ReturnType<typeof terminal>>) => t.screen().split("\n").findLast(line => line.startsWith("╭"))

  it("sits beside the command count and the model name, stays at narrow widths and opens each tab separately", async () => {
    const t = await terminal(({ alpha, beta }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [agent("a", "running"), agent("b", "waiting_on_parent", { parentRowId: "a" }), command] })
      beta.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [command] })
    })
    await waitUntil(t, "● 2 working")
    expect(top(t)).toMatch(/ ● 2 working ── 1 command ── \S.* ─╮$/)
    expect(border(t)).not.toMatch(/Idle|command/)
    expect(t.screen().match(/● 2 working/g)).toHaveLength(1)
    expect(sameColor(spanColor(t.captureSpans(), "●")!, resolvedTheme.primary)).toBe(true)
    for (const width of [48, 34]) {
      t.renderer.resize(width, 30)
      await t.settle()
      expect(top(t)).toContain("● 2 working ── 1 command ")
    }
    t.renderer.resize(120, 30)
    await t.settle()
    await click(t, "1 command")
    await waitUntil(t, "Dev server")
    expect(t.screen()).toContain("tab agents")
    t.mockInput.pressEscape()
    await t.settle()
    await click(t, "2 working")
    await waitUntil(t, "Agent b")
    expect(t.screen()).toContain("tab commands")

    // Without a working agent the control stays without a number, and it goes with the last agent.
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: agent("b", "completed", { parentRowId: "a" }) } })
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: agent("a", "failed") } })
    await waitUntil(t, "Failed 1")
    t.mockInput.pressEscape()
    await waitUntil(t, "○ Agents")
    expect(top(t)).toContain("○ Agents")
    await click(t, "○ Agents")
    await waitUntil(t, "Failed 1")
    for (const rowId of ["a", "b"]) t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.removed", rowId } })
    await waitUntil(t, "No agents in this session")
    t.mockInput.pressEscape()
    await t.settle()
    expect(t.screen()).not.toContain("○ Agents")

    // The command count needs no agent, and it goes with the last running command.
    expect(top(t)).toMatch(/─ 1 command ── \S/)
    await click(t, "1 command")
    await waitUntil(t, "Dev server")
    t.mockInput.pressEscape()
    await t.settle()
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: { ...command, status: "completed" } } })
    await t.settle()
    expect(top(t)).not.toContain("command")
  })

  it.each([false, true])("distinguishes model and background waits with the same three working agents (parked: %s)", async (waitingOnBackgroundWork) => {
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [agent("a", "running"), agent("b", "running"), agent("c", "running"), command] })
      const view = { ...IDLE, activity: waitingOnBackgroundWork ? IDLE.activity : "waiting" as const, activeSubagentCount: 3, waitingOnBackgroundWork }
      alpha.queries.statusSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view })), snapshotPosition: 0 })
    })
    await waitUntil(t, "3 working")
    const expected = waitingOnBackgroundWork ? /Waiting on work / : /Waiting (?!on work)/
    for (const width of [60, 34]) {
      t.renderer.resize(width, 30)
      await t.settle()
      expect(border(t)).toMatch(expected)
      expect(top(t)).toContain("● 3 working")
      if (width === 60) {
        expect(top(t)).toContain("● 3 working ── 1 command ")
        await click(t, "1 command")
        await waitUntil(t, "Dev server")
        t.mockInput.pressEscape()
        await t.settle()
      }
    }
    await click(t, "3 working")
    await waitUntil(t, "Agent a")
  })

  it("gives a named wait priority over hints", async () => {
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [agent("a", "running")] })
      const view = { ...IDLE, waitingOnBackgroundWork: true, replyWaits: [{ sessionId: "a", name: "Agent a" }] }
      alpha.queries.statusSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view })), snapshotPosition: 0 })
    })
    t.renderer.resize(60, 30)
    await t.settle()
    expect(border(t)).toContain("Waiting for message response")
    expect(top(t)).toContain("● 1 working")
  })

  it("keeps Agents reachable when a question replaces the prompt", async () => {
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [agent("a", "running")] })
      alpha.queries.questionSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: question })), snapshotPosition: 0 })
    })
    await waitUntil(t, "Choose a color")
    expect(t.screen().trimEnd().split("\n").at(-1)).toContain("● 1 working")
    expect(t.screen().match(/● 1 working/g)).toHaveLength(1)
    await click(t, "1 working")
    await waitUntil(t, "Agent a")
    expect(t.screen()).toContain("Needs you")
  })

  it("returns to the question draft without an agent and follows the next question", async () => {
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [] })
      alpha.queries.questionSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: question })), snapshotPosition: 0 })
    })
    await waitUntil(t, "Choose a color")
    expect(t.screen()).toContain("○ Agents")
    t.mockInput.pressArrow("down")
    await t.mockInput.typeText("Amber")
    await waitUntil(t, "Amber")
    t.mockInput.pressKey("t", { ctrl: true })
    await t.settle()
    expect(t.screen()).not.toContain("Amber")
    await click(t, "○ Agents")
    await waitUntil(t, "Needs you")
    expect(t.screen()).toContain("> Choose a color")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.screen()).not.toContain("tab commands")
    await t.mockInput.typeText("s")
    await waitUntil(t, "Ambers")
    const next = { ...question, toolUseId: "next", timestamp: 2, questions: [{ ...question.questions[0]!, question: "Continue?" }] }
    t.alpha.publish({ cursor: questionCursor("same"), payload: { kind: "question.updated", question: next } })
    await waitUntil(t, "Continue?")
    await click(t, "○ Agents")
    await waitUntil(t, "> Continue?")
    t.alpha.publish({ cursor: questionCursor("same"), payload: { kind: "question.removed" } })
    await waitUntil(t, "No agents in this session")
  })

  it("opens this chat's watches without counting them as agents and controls the selected watch across updates", async () => {
    const watch = {
      id: "one", title: "Mobile PR 28", ownerId: "same", targetId: "reviewer", status: "Active",
      paused: false, rule: "Until green", instructions: "Fix checks", lastEvent: "Head changed", nextAt: null,
    }
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = () => ({ snapshotPosition: 0, rows: [] })
      alpha.queries.triggerSnapshot = () => ({ snapshotPosition: 0, triggers: [watch, { ...watch, id: "other", title: "Another chat", ownerId: "elsewhere" }] })
      alpha.mutations["triggers.control"] = ({ action }) => action === "edit" ? { ok: false, error: "Edit refused" } : { ok: true }
    })
    const publish = (row: typeof watch | null) => t.alpha.publish({
      cursor: workspaceDomainCursor("triggers"), payload: { kind: "triggers.changed", id: watch.id, row },
    })
    expect(top(t)).toContain("○ Agents")
    await click(t, "○ Agents")
    await waitUntil(t, "Watching")
    expect(t.screen()).toContain("Agents 0")
    expect(t.screen()).toContain("> Mobile PR 28")
    expect(t.screen()).not.toContain("Another chat")
    t.mockInput.pressEnter()
    await waitUntil(t, "Fix checks")
    expect(sameColor(spanColor(t.captureSpans(), "Mobile PR 28")!, resolvedTheme.text)).toBe(true)
    for (const label of ["Owner: Alpha chat", "reviewer", "Until green", "Head changed", "Pause", "Edit", "Stop"]) expect(t.screen()).toContain(label)
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.updated", row: agent("reviewer", "completed", { title: "Hand off First" }) } })
    await waitUntil(t, "Agent: Hand off First")
    t.alpha.publish({ cursor: backgroundCursor("same"), payload: { kind: "background.row.removed", rowId: "reviewer" } })
    await waitUntil(t, "Agent: reviewer")
    await click(t, "Pause")
    publish({ ...watch, status: "Paused", paused: true })
    await waitUntil(t, "Resume")
    await click(t, "Resume")
    publish(watch)
    await waitUntil(t, "Pause")
    t.renderer.resize(34, 20)
    await t.settle()
    t.mockInput.pressKey("e")
    await t.settle()
    await t.mockInput.pasteBracketedText("\nReport failures")
    publish({ ...watch, lastEvent: "New review" })
    await waitUntil(t, "Report failures")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.toast.current).toEqual({ variant: "error", message: "Edit refused" })
    expect(t.screen()).toContain("Report failures")
    t.alpha.mutations["triggers.control"] = () => ({ ok: true })
    await t.mockInput.typeText(".")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.screen()).toContain("New review")
    await click(t, "Stop")
    await waitUntil(t, "Confirm stop")
    t.mockInput.pressEnter()
    await t.settle()
    expect(t.alpha.commands.filter(({ type }) => type === "triggers.control")).toEqual([
      { type: "triggers.control", id: "one", action: "pause" },
      { type: "triggers.control", id: "one", action: "resume" },
      { type: "triggers.control", id: "one", action: "edit", instructions: "Fix checks\nReport failures" },
      { type: "triggers.control", id: "one", action: "edit", instructions: "Fix checks\nReport failures." },
      { type: "triggers.control", id: "one", action: "stop" },
    ])
    publish(null)
    await waitUntil(t, "No agents in this session")
    t.mockInput.pressEscape()
    await t.settle()
    expect(top(t)).not.toContain("○ Agents")
  })

  it("retries a failed pull request reading from Agents without any work rows", async () => {
    const t = await terminal(({ alpha }) => {
      alpha.queries.sessionBackgroundWork = async () => ({ snapshotPosition: 0, rows: [], pullRequestsFailed: true as const })
    })
    expect(t.screen()).toContain("○ Agents")
    await click(t, "○ Agents")
    await waitUntil(t, "Retry")
    t.alpha.queries.sessionBackgroundWork = async () => ({
      snapshotPosition: 1, rows: [], pullRequests: [{ label: "acme/mobile#482", url: "https://github.com/acme/mobile/pull/482", source: "Mentioned" as const }],
    })
    await click(t, "Retry")
    await waitUntil(t, "acme/mobile#482")
    expect(t.screen()).not.toContain("Retry")
    t.mockInput.pressEscape()
    await t.settle()
    expect(top(t)).toContain("○ Agents")
  })
})
