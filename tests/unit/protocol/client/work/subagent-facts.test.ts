import { describe, expect, it } from "bun:test"
import type { ChildSessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { subagentFacts } from "../../../../../src/protocol/client/work/subagent-facts.js"

const row: Extract<ChildSessionRow, { kind: "subagent" }> = {
  id: "child", kind: "subagent", admittedActions: [], parentSessionId: "chat", parentToolUseId: "dispatch",
  title: "Measure scrolling", shortTitle: "Measure scrolling", lifecycleState: "inactive", notices: [],
  createdAt: "2026-01-01T00:00:00Z", lastUpdated: "2026-01-01T00:00:00Z", executionCwd: "/workspace", inputMode: { kind: "message" },
  totalsLoading: false, totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalTokens: 0, contextPercent: 0, contextPromptTokens: 0, durationMs: 451_000,
  agent: { persona: "Explorer", model: "claude-opus-5-6", effort: "low" },
}
const idle = { interruptible: false, waitingOn: undefined }

describe("facts of an opened subagent", () => {
  it("states the persona, the outcome, how long it ran, and the model with its effort", () => {
    const facts = subagentFacts({ ...row, runOutcome: "completed" }, idle, undefined)
    expect(facts).toEqual({ mark: "done", parts: ["Subagent", "Explorer", "Completed", "7m 31s", expect.stringMatching(/opus-5.6 low$/)] })
  })

  it("names the model that serves it now, and no duration while it works or while its totals load", () => {
    expect(subagentFacts(row, { ...idle, interruptible: true }, "gpt-6-astra high")).toEqual({ mark: "running", parts: ["Subagent", "Explorer", "Running", "gpt-6-astra high"] })
    expect(subagentFacts({ ...row, runOutcome: "partial" }, { ...idle, interruptible: true }, "model")?.parts, "a resumed agent").toEqual(["Subagent", "Explorer", "Running", "model"])
    expect(subagentFacts(row, { interruptible: true, waitingOn: "Waiting on parent" }, "gpt-6-astra high")).toEqual({ mark: "waiting", parts: ["Subagent", "Explorer", "Waiting on parent", "gpt-6-astra high"] })
  })

  it.each([
    ["partial", "held", "Partial"], ["failed", "failed", "Failed"], ["stopped", "ended", "Canceled"], ["cancelled", "ended", "Canceled by the parent"],
  ] as const)("states the outcome %s", (runOutcome, mark, word) => {
    expect(subagentFacts({ ...row, runOutcome }, idle, "model")).toEqual({ mark, parts: ["Subagent", "Explorer", word, "7m 31s", "model"] })
  })

  it("reads an agent that a Resume would continue as interrupted, and no session but a subagent", () => {
    const { agent: _agent, ...unnamed } = row
    expect(subagentFacts({ ...unnamed, admittedActions: ["subagent.resume"] }, idle, undefined)).toEqual({ mark: "held", parts: ["Subagent", "Interrupted"] })
    expect(subagentFacts({ ...row, kind: "chat" }, idle, undefined)).toBeUndefined()
    expect(subagentFacts(null, idle, undefined)).toBeUndefined()
  })
})
