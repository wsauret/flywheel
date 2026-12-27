import assert from "node:assert/strict"
import { describe, test } from "bun:test"
import { createRoot } from "solid-js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { foldTranscript } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { createBlockDisclosure } from "../../../app/transcript/blocks/block-disclosure.js"
import { createBlockLanding } from "../../../app/transcript/transcript-scroll.js"
import { presentWebTranscript, rowHolding, rowIdentity, rowIndex, type TranscriptViewRow } from "./tool-runs.js"
import { createTurnFolds, foldWebTurns, turnCalls, turnFoldSummary } from "./turn-folds.js"

const person: FrontendOutputBlock = { kind: "userMessage", id: "person", content: "Do it", timestamp: 1000, pending: false, injected: false }
const narration: FrontendOutputBlock = { kind: "text", id: "narration", content: "Working", timestamp: 2000 }
const answer: FrontendOutputBlock = { kind: "text", id: "answer", content: "Done", timestamp: 373000 }
const command: FrontendOutputBlock = { kind: "tool", id: "command", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "pwd" }, status: "completed", timestamp: 3000 }
const review: FrontendOutputBlock = { kind: "system", id: "review-notice:change", message: "Updated skill: deployment.", timestamp: 4000 }
const report: FrontendOutputBlock = { kind: "system", id: "review-notice:memory", message: "Saved 1 memory.", timestamp: 4100 }
const viewOf = (blocks: readonly FrontendOutputBlock[]) => presentWebTranscript(foldTranscript(blocks, true))
const kinds = (blocks: readonly FrontendOutputBlock[], atRest = true) => foldWebTurns(viewOf(blocks), atRest).rows.map(row => row.kind)

test("a running turn gains a fold at settlement and restores its progress when opened", () => {
  const view = viewOf([person, narration, command, answer])
  assert.deepEqual(foldWebTurns(view, false).rows.map(row => row.kind), ["userMessage", "text", "toolGroup", "text"])
  const settled = foldWebTurns(view, true)
  assert.deepEqual(settled.rows.map(row => row.kind), ["userMessage", "turnFold", "text", "toolGroup", "text"])
  const folded = foldWebTurns(view, true, () => false)
  assert.deepEqual(folded.rows.map(row => row.kind), ["userMessage", "turnFold", "text"])
  const opened = foldWebTurns(view, true, () => true)
  assert.deepEqual(opened.rows.filter(row => row.kind !== "turnFold"), view.rows)
  assert.deepEqual(opened, settled)
  const fold = folded.rows[1]
  assert.ok(fold?.kind === "turnFold")
  assert.equal(turnFoldSummary({ ...fold, timestamp: Date.now() }), "Worked 6m 12s, ran a command")
  assert.equal(rowIndex(opened.rows, [person, narration, command, answer], 40, fold.id), 41)

  const later = viewOf([person, narration, command, answer, { ...review, timestamp: 374000 }, { ...report, timestamp: 375000 }])
  const updated = foldWebTurns(later, true, id => id === fold.id ? false : undefined)
  assert.deepEqual(updated.rows.slice(0, 3), folded.rows)
  const group = updated.rows[3]
  assert.ok(group?.kind === "toolGroup")
  assert.equal(group, later.rows.at(-1))
  assert.equal(rowHolding(updated.rows, `system:${review.id}`), group.id)
  assert.equal(rowHolding(updated.rows, `system:${report.id}`), group.id)
})

test("returned input stays after a closed fold and appears once when opened, and a watch event folds with the turn's work", () => {
  const returned: FrontendOutputBlock = {
    kind: "system", id: "returned-input:child:person:send", message: "Explorer finished before reading your message:\n\nrename `foo` to `bar`", timestamp: 4000,
  }
  const watch: FrontendOutputBlock = { kind: "system", id: "watch:bash-bg-1:42", message: "ERROR one", timestamp: 4500, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "event" } }
  const ordinary: FrontendOutputBlock = { kind: "system", id: "ordinary", message: "Updated skill.", timestamp: 5000 }
  const view = viewOf([person, narration, command, review, report, returned, watch, ordinary, answer])
  const folded = foldWebTurns(view, true, () => false)
  assert.deepEqual(folded.rows.map(row => row.kind), ["userMessage", "turnFold", "system", "text"])
  assert.equal(folded.rows[2], returned)
  const fold = folded.rows[1]
  assert.ok(fold?.kind === "turnFold")
  assert.ok(!fold.rows.includes(returned))
  assert.equal(rowHolding(fold.rows, "system:watch:bash-bg-1:42"), "toolGroup:system:watch:bash-bg-1:42")
  assert.ok(fold.rows.includes(ordinary))
  assert.equal(turnFoldSummary({ ...fold, timestamp: Date.now() }), "Worked 6m 12s, ran a command, used 1 tool")
  assert.deepEqual(turnCalls(fold).map(call => call.id), [command.id, review.id])
  const opened = foldWebTurns(view, true, () => true)
  assert.deepEqual(opened.rows.filter(row => row.kind !== "turnFold"), view.rows)
  assert.equal(opened.rows.filter(row => row === returned).length, 1)
})

test("unanswered turns, direct answers and reported errors stay open, but failed calls can fold", () => {
  assert.deepEqual(kinds([person, narration, command]), ["userMessage", "text", "toolGroup"])
  assert.deepEqual(kinds([person, command, narration, { kind: "question", toolUseId: "waiting", questions: [], timestamp: 4000 }]), ["userMessage", "toolGroup", "text"])
  assert.deepEqual(kinds([person, answer]), ["userMessage", "text"])
  assert.deepEqual(kinds([person, command, { kind: "system", id: "error", message: "Failed", level: "error", timestamp: 4000 }, answer]), ["userMessage", "toolGroup", "system", "text"])
  assert.deepEqual(kinds([person, { ...command, exitCode: 1 }, answer]), ["userMessage", "turnFold", "toolGroup", "text"])
  assert.deepEqual(kinds([person, narration, command, answer, { ...command, id: "later" }]), ["userMessage", "text", "toolGroup", "text", "toolGroup"])
  assert.deepEqual(kinds([person, command, narration, review, { ...command, id: "later" }]), ["userMessage", "toolGroup", "text", "toolGroup"])
})

test("the line counts parent commands, tools and delegated runs but no files; saved questions fold too", () => {
  const edit: FrontendOutputBlock = { ...command, id: "edit", name: "edit", action: "file_edit", fileChangeKind: "patch" }
  const agent: FrontendOutputBlock = {
    kind: "agentGroup", id: "agent", toolUseId: "child", containerKind: "subagent", label: "Explorer",
    description: "Find it", status: "completed", children: [command], totalToolCount: 1, timestamp: 5000,
  }
  const question: FrontendOutputBlock = { kind: "question", toolUseId: "question", questions: [], answers: {}, timestamp: 6000 }
  assert.deepEqual(kinds([person, question, answer]), ["userMessage", "turnFold", "question", "text"])
  const workflow: FrontendOutputBlock = { ...agent, id: "workflow", containerKind: "workflow" }
  const view = viewOf([person, command, edit, { ...edit, id: "edit-again" }, agent, workflow, question, answer])
  const folded = foldWebTurns(view, true, () => false)
  // The workflow's card stays in view after the fold, before the answer, and
  // the line does not count it.
  assert.deepEqual(folded.rows.map(row => row.kind === "agentGroup" ? row.containerKind : row.kind), ["userMessage", "turnFold", "workflow", "text"])
  const fold = folded.rows[1]
  assert.ok(fold?.kind === "turnFold")
  assert.equal(turnFoldSummary({ ...fold, timestamp: Date.now() }), "Worked 6m 12s, ran a command, used 2 tools, 1 subagent")
  const opened = foldWebTurns(view, true, () => true)
  assert.equal(opened.rows.filter(row => row.kind === "agentGroup" && row.containerKind === "workflow").length, 1, "an open fold shows the card once, in its place")
  // A turn whose only work launched a workflow has nothing else to fold.
  assert.deepEqual(kinds([person, workflow, answer]), ["userMessage", "agentGroup", "text"])
  assert.equal(rowHolding(folded.rows, "tool:question"), fold.id)
  const failed = { ...agent, status: "error" as const, failure: { title: "Failed", message: "Failed", guidance: "" } }
  assert.deepEqual(kinds([person, { ...failed, linkUri: "flywheel://session/child" }, answer]), ["userMessage", "agentGroup", "text"])
  // A launch refused before a child existed is a failed call, which can fold.
  assert.deepEqual(kinds([person, failed, answer]), ["userMessage", "turnFold", "toolGroup", "text"])
})

test("a delivered mid-turn redirect does not settle narration, and partial spans stay open", () => {
  const redirected = foldWebTurns(viewOf([person, command, narration, { ...person, id: "redirect", timestamp: 4000 }]), false)
  assert.deepEqual(redirected.rows.map(row => row.kind), ["userMessage", "toolGroup", "text", "userMessage"])
  assert.deepEqual(kinds([command, answer]), ["toolGroup", "text"])
  const settled = foldWebTurns(viewOf([person, command, answer]), true)
  const foldId = rowIdentity(settled.rows[1]!)
  const nextTurn = viewOf([person, command, answer, { ...person, id: "next" }, { ...command, id: "next-command" }, { ...narration, id: "next-narration" }, { ...person, id: "redirect" }])
  const folded = foldWebTurns(nextTurn, false, () => false, new Set([foldId]))
  assert.deepEqual(folded.rows.map(row => row.kind), ["userMessage", "turnFold", "text", "userMessage", "toolGroup", "text", "userMessage"])
})

describe("a turn the window opened inside", () => {
  const unchosen = () => undefined
  const running: FrontendOutputBlock = { ...command, status: "pending" }
  const identities = (rows: readonly TranscriptViewRow[]) => rows.map(rowIdentity)
  /** The open fold's line reads the fold row's own work. */
  const openFold = (rows: readonly TranscriptViewRow[]) => {
    const fold = rows.find(row => row.kind === "turnFold")
    assert.ok(fold?.kind === "turnFold", "the turn keeps its fold row")
    assert.equal(fold.open, true, "the fold arrives open")
    assert.deepEqual(turnCalls(fold).map(call => call.id), ["command"], "the fold counts the turn's work")
    return fold
  }

  test("presents as an open fold when an older page brings its person message", () => {
    const folds = createTurnFolds()
    const seen = identities(folds(viewOf([command, narration, answer]), true, unchosen).rows)
    assert.deepEqual(seen, ["toolGroup:tool:command", "text:narration", "text:answer"])
    const paged = folds(viewOf([person, command, narration, answer]), true, unchosen).rows
    const fold = openFold(paged)
    assert.deepEqual(identities(paged), ["userMessage:person", fold.id, ...seen], "every row the reader saw keeps its key")
    const later = viewOf([person, command, narration, answer, { ...person, id: "next" }])
    assert.deepEqual(folds(later, false, unchosen).rows.map(row => row.kind), ["userMessage", "turnFold", "toolGroup", "text", "text", "userMessage"], "a new running turn keeps the settled fold")
    assert.equal(createTurnFolds()(later, false, unchosen).rows.some(row => row.kind === "turnFold"), false, "another session has not seen the answer settle")
    const close = (id: string) => id === fold.id ? false : undefined
    assert.deepEqual(folds(later, false, close).rows.map(row => row.kind), ["userMessage", "turnFold", "text", "userMessage"], "the reader can close the settled fold")
    assert.deepEqual(folds(viewOf([person, command, narration, answer]), true, close).rows.map(row => row.kind), ["userMessage", "turnFold", "text"], "recovery respects the reader's close")
  })

  test("stays open through a running frame with no answer yet", () => {
    const folds = createTurnFolds()
    assert.deepEqual(identities(folds(viewOf([running]), false, unchosen).rows), ["toolGroup:tool:command"])
    assert.deepEqual(identities(folds(viewOf([person, running]), false, unchosen).rows), ["userMessage:person", "toolGroup:tool:command"])
    const settled = folds(viewOf([person, command, answer]), true, unchosen).rows
    assert.deepEqual(identities(settled), ["userMessage:person", openFold(settled).id, "toolGroup:tool:command", "text:answer"])
  })

  test("stays open when narration comes before a different final answer", () => {
    const folds = createTurnFolds()
    folds(viewOf([running, narration]), false, unchosen)
    folds(viewOf([person, command, narration]), false, unchosen)
    const settled = folds(viewOf([person, command, narration, answer]), true, unchosen).rows
    assert.deepEqual(identities(settled), ["userMessage:person", openFold(settled).id, "toolGroup:tool:command", "text:narration", "text:answer"])
  })
})

test("search disclosure opens the fold before rowHolding lands on its original work row", () => {
  createRoot(dispose => {
    const disclosure = createBlockDisclosure()
    let view = viewOf([])
    const current = () => foldWebTurns(view, true, id => disclosure.state("session", id)().open).rows
    const landing = createBlockLanding({
      rows: current,
      reveal: row => {
        if (row.kind === "turnFold") disclosure.setOpen("session", row.id, true)
      },
      center: () => true,
    })
    landing.land("tool:command")
    view = viewOf([person, command, answer])
    const closed = foldWebTurns(view, true, () => false)
    const foldId = rowHolding(closed.rows, "tool:command")
    assert.ok(foldId !== undefined && foldId.startsWith("turnFold:"))
    assert.equal(landing.reconcile(), true)
    const opened = foldWebTurns(view, true, id => disclosure.state("session", id)().open)
    assert.equal(rowHolding(opened.rows, "tool:command"), rowHolding(view.rows, "tool:command"))
    disclosure.setOpen("session", foldId, false)
    view = viewOf([person, command, answer, { ...person, id: "next" }])
    assert.equal(landing.reconcile(), false)
    const closedAgain = current()[1]
    assert.ok(closedAgain?.kind === "turnFold")
    assert.equal(closedAgain.open, false)
    dispose()
  })
})
