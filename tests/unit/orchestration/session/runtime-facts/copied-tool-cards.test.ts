import { expect, test } from "bun:test"
import { parseToolCardCopiedFact } from "../../../../../src/orchestration/session/runtime-facts/copied-tool-cards.js"

const run = { toolUseId: "dispatch", totalToolCount: 5, totalTokens: 900, duration: 9_000, model: "test-model high", linkUri: "flywheel://session/child", description: "Trace it", agentType: "explorer", ownsSettlement: true }

// A forked chat keeps its records for as long as it lives, and its cards have no other source. A change of what a card
// holds must read these records or convert them.
test("the records that forks have stored stay readable", () => {
  const records: object[] = [
    { ...run, status: "partial", summary: "Traced half", attempts: [
      { summary: { ...run, status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "Retry.", detail: "429", action: { label: "Sign in", command: "/login" } } }, resumes: [] },
      { summary: { ...run, status: "partial", summary: "Traced half" }, resumes: [{ toolUseId: "resume", sameRun: false }] },
    ] },
    { toolUseId: "launch", totalToolCount: 0, duration: 60_000, linkUri: "flywheel://workflow/run", label: "Review files", ownsSettlement: false, status: "interrupted", card: {
      done: 9, total: 16, failed: 1, finishedFailed: 1, running: 0, parked: 2, coverage: [{ text: "7 of 8 files", tone: "failed" }], before: 1, after: 2, phases: [
        { key: "scout", phaseId: "scout", name: "Scout", form: "single", state: "done", done: 1, total: 1, failed: 0, activeMs: 5_000, detail: { text: "Found it", tone: "muted" },
          agents: [{ agentNodeId: "scout", attemptId: "scout:1", label: "scout", briefId: "review.scout", persona: "explorer", state: "done", startedAt: 1_000, activeMs: 5_000, detail: "Found it" }] },
        { key: "hunt", phaseId: "hunt", name: "Hunt", round: 2, form: "list", state: "parked", done: 5, total: 8, failed: 1, agentCount: 8, units: { done: 4, failed: 1, running: 0, parked: 2 },
          agents: [{ agentNodeId: "hunt:a", label: "a", state: "parked" }], agentsMore: { count: 7, done: 4, running: 0, parked: 1, failed: 1, waiting: 1, skipped: 0 } },
        { key: "report", phaseId: "report", name: "Report", form: "parallel", state: "waiting", done: 0, total: 2, failed: 0, agentCount: 2, agentNames: ["writer", "editor"] },
      ],
    } },
  ]
  // An interrupted record, such as the one above, had no reason at first.
  records.push({ ...run, status: "interrupted", interruption: "unexpected_exit" })
  for (const payload of records) {
    const record = { type: "tool.card.copied", version: 1, actor: "flywheel", payload }
    expect<unknown>(parseToolCardCopiedFact(record)).toEqual(record)
  }
})
