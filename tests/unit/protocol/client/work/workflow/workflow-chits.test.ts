import { describe, expect, it } from "bun:test"
import { workflowChits } from "../../../../../../src/protocol/client/work/workflow/workflow-chits.js"

const bar = (segments: readonly { readonly tone: string; readonly chits: number }[]) => segments.map(({ tone, chits }) => `${tone}:${chits}`).join(" ")

describe("the chits of a workflow's progress", () => {
  it("draws one chit for each unit while the units fit the slots, in the order done, failed, running, parked, pending", () => {
    const segments = workflowChits({ done: 6, failed: 1, running: 11, parked: 1, total: 21 }, 30)
    expect(bar(segments)).toBe("done:6 failed:1 running:11 parked:1 pending:2")
  })

  it("keeps all five states visible and takes excess chits from the largest group", () => {
    const segments = workflowChits({ done: 25, failed: 1, running: 2, parked: 1, total: 30 }, 12)
    expect(bar(segments)).toBe("done:8 failed:1 running:1 parked:1 pending:1")
  })

  it("distributes multiple spare chits in proportion", () => {
    const segments = workflowChits({ done: 6, failed: 1, running: 11, parked: 0, total: 21 }, 20)
    expect(bar(segments)).toBe("done:6 failed:1 running:10 pending:3")
  })

  it("gives a spare chit by the share a state still lacks, so a forced chit never takes a second one", () => {
    // Shares of 10 slots: done 6.2 (6), failed 0.9 (forced to 1), pending
    // 2.9 (2). The spare chit goes to pending, whose share exceeds what it
    // holds by the most; the share minus its floor would give failed a second.
    const segments = workflowChits({ done: 62, failed: 9, running: 0, parked: 0, total: 100 }, 10)
    expect(bar(segments)).toBe("done:6 failed:1 pending:3")
  })

  it("draws no chit for a plan with no units", () => {
    expect(workflowChits({ done: 0, failed: 0, running: 0, parked: 0, total: 0 }, 12)).toEqual([])
  })
})
