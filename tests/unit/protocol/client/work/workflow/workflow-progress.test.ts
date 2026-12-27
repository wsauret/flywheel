import { describe, expect, test } from "bun:test"
import { workflowCard } from "../../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { coveragePart, workflowProgress, workflowProgressCount, workflowSummaryText } from "../../../../../../src/protocol/client/work/workflow/workflow-progress"
import { attemptOf, stage } from "../../../../workflows/vm/_map-fixtures.js"
import { phaseBindings, phaseControl, stepLoopControl, stepLoopBindings, drive, eachBindings, eachControl, frontendView, items, mapBindings, mapControl, mapOutcome, startNext, surveyBindings, surveyControl, wideBindings, wideControl } from "../../../../workflows/vm/_tree-fixtures.js"

describe("workflow progress", () => {
  test("retains the failed agent after execution ends without a current node", () => {
    const failed = drive(phaseControl(false), () => ({ fail: "implementation failed" }))
    const view = frontendView(failed, phaseBindings(false))
    expect(view.tree.currentAgentNodeId).toBeUndefined()
    expect(workflowProgress(view)).toMatchObject({ current: { id: "in-turn:node:1:attempt:1" }, failed: 1, done: 2, total: 3 })
  })

  test("names the repeat's final round and reason for stopping", () => {
    for (const [outcome, iteration, words] of [["dry", 1, "dry"], ["bound", 5, "max 5 rounds"], ["stuck", 2, "stuck"]] as const) {
      const view = frontendView(drive(stepLoopControl(outcome === "stuck"), () => ({ handoff: { summary: "Result", findings: outcome === "dry" ? [] : ["the same defect"] } })), stepLoopBindings)
      const stopped = workflowCard(workflowOutline(view), { settled: true, size: "full" }).phases.filter(phase => phase.detail?.text.includes("stopped:"))
      expect(stopped.map(phase => phase.detail?.text)).toEqual([`Result · stopped: ${outcome === "dry" ? "nothing left" : outcome === "stuck" ? "no progress" : "limit of 5 rounds"}`])
      expect(view.tree.nodes.find((node) => node.kind === "repeat")?.label).toBe("Investigate → Fix")
      expect(workflowSummaryText(workflowProgress(view))).toEndWith(`round ${iteration} of at most 5 · ${words}`)
    }
  })
})

describe("tree workflow progress", () => {
  test("counts a list by phase before expansion, then by agent through a failure and the settled join", () => {
    const control = mapControl()
    const launch = workflowProgress(frontendView(control, mapBindings))
    expect(launch).toMatchObject({ done: 0, total: 4, failed: 0 })
    expect(workflowSummaryText(launch)).toBe("0/4 done · Review: waiting for its items")

    const answer = mapOutcome(items("a", "b", "c"), new Set([attemptOf(stage(2, 1))]))
    const expanded = drive(control, answer, (current) => current.graph.nodes.some(({ kind }) => kind === "item"))
    const progress = workflowProgress(frontendView(expanded, mapBindings))
    // Plan, two phases of a stream over three items, and the tail: an item
    // that moves through two phases is two units, one for each agent.
    expect(progress).toMatchObject({ done: 1, total: 8, failed: 0 })
    expect(progress.completed.map(({ name }) => name)).toEqual(["Plan"])
    expect(progress.current?.id).toBe(attemptOf(stage(1, 1)))
    expect(workflowSummaryText(progress)).toBe("1/8 done · Review: 0/3 agents, join pending")

    const midway = drive(expanded, answer, (current) => current.attempts.some(({ state }) => state._tag === "failed"))
    expect(workflowSummaryText(workflowProgress(frontendView(midway, mapBindings)))).toBe("5/8 done, 1 failed · Review: 2/3 agents, 1 failed, join pending")

    const settled = workflowProgress(frontendView(drive(midway, answer), mapBindings))
    expect(settled).toMatchObject({ done: 8, total: 8, failed: 1 })
    expect(settled.current).toBeUndefined()
    // The list contributes to the counts, but only its join names its results.
    expect(settled.completed.map(({ name }) => name)).toEqual(["Plan", "Tail"])
    expect(workflowSummaryText(settled)).toBe("8/8 done, 1 failed · Review: 3/3 agents, 1 failed, joined")
  })

  test("counts the planned rounds of a repeat over items, one unit for each agent of each round", () => {
    const answer = (attemptId: string) => ({ handoff: attemptId.startsWith("each:node:1:") ? { summary: "The items.", items: [{ id: "a" }, { id: "b" }, { id: "c" }] } : { summary: "done" } })
    const opened = drive(eachControl(), answer, (control) => control.attempts.some(({ definitionId, state }) => definitionId === "source" && state._tag === "completed"))
    // The source, and one round of `work` for each of three items.
    expect(workflowProgress(frontendView(opened, eachBindings))).toMatchObject({ done: 1, total: 4 })
    expect(workflowProgress(frontendView(drive(opened, answer), eachBindings))).toMatchObject({ done: 4, total: 4 })
  })

  test("names how many agents run when several run at once, on the summary line and the card's count", () => {
    const first = startNext(wideControl(3))
    const one = workflowProgress(frontendView(first, wideBindings))
    expect(one.running).toBe(1)
    expect(one.current?.id).toBe("input-mapped:node:1:item:1:phase:1:attempt:1")
    expect(workflowSummaryText(one)).toBe("0/7 done · Review: 0/3 agents, join pending")
    const three = workflowProgress(frontendView(startNext(startNext(first)), wideBindings))
    expect(three.running).toBe(3)
    expect(workflowSummaryText(three)).toBe("0/7 done, 3 running · Review: 0/3 agents, join pending")
    expect(workflowProgressCount(three)).toBe("0/7 done, 3 running")
  })

  test("leads about 85 items with one short aggregate line", () => {
    const progress = workflowProgress(frontendView(wideControl(85), wideBindings))
    expect(progress).toMatchObject({ done: 0, total: 171 })
    expect(workflowSummaryText(progress)).toBe("0/171 done · Review: 0/85 agents, join pending")
  })

  test("names coverage beside the join, and incomplete coverage never reads as full", () => {
    const partial = workflowProgress(frontendView(surveyControl([
      { id: "a", priority: "required", report: "surveyed" },
      { id: "b", priority: "required", report: "inaccessible" },
      { id: "c", priority: "supporting", report: "fail" },
    ]), surveyBindings))
    expect(workflowSummaryText(partial)).toBe("8/8 done, 1 failed · Verify: 3/3 agents, 1 failed, joined, coverage required 1 of 2, 1 unsurveyed")
    expect(coveragePart(partial.lists[0]?.join)?.tone).toBe("failed")
    expect(workflowProgressCount(partial)).toBe("8/8 done, 1 failed · coverage required 1 of 2, 1 unsurveyed")

    const full = workflowProgress(frontendView(surveyControl([
      { id: "a", priority: "required", report: "surveyed" },
      { id: "b", priority: "supporting", report: "inaccessible" },
    ]), surveyBindings))
    expect(workflowProgressCount(full)).toBe("6/6 done · coverage required 1 of 1")
    expect(coveragePart(full.lists[0]?.join)?.tone).toBe("done")

    // A survey of supporting targets alone reached no required target, so
    // it never reads as done, even when every item it ran failed.
    const unrequired = workflowProgress(frontendView(surveyControl([
      { id: "a", priority: "supporting", report: "fail" },
      { id: "b", priority: "supporting", report: "fail" },
    ]), surveyBindings))
    expect(workflowProgressCount(unrequired)).toBe("6/6 done, 2 failed · coverage no required targets")
    expect(coveragePart(unrequired.lists[0]?.join)?.tone).toBe("failed")

    // An empty manifest reads as zero targets, never as a full ratio.
    const empty = workflowProgress(frontendView(surveyControl([]), surveyBindings))
    expect(workflowSummaryText(empty)).toBe("2/2 done · Verify: 0 targets, joined")
    expect(workflowProgressCount(empty)).toBe("2/2 done")
  })
})
