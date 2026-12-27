import { describe, expect, it } from "bun:test"
import { workflowAgentPlace, workflowOutline, workflowPhaseTitle, type WorkflowOutline } from "../../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowSummaryText } from "../../../../../../src/protocol/client/work/workflow/workflow-progress.js"
import type { LoadedWorkflowView } from "../../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { FINDINGS_CHECKS, FINDINGS_REVIEWS, INPUT_GROUP, MAP_GROUP, attemptOf, dryRound, inputStage, stage } from "../../../../workflows/vm/_map-fixtures.js"
import { debugBindings, debugControl, drive, dryBindings, dryControl, failedBranch, findingsBindings, findingsControl, frontendView, interrupt, mapBindings, mapControl, phaseBindings, phaseControl, startNext, wideBindings, wideControl } from "../../../../workflows/vm/_tree-fixtures.js"

/** Each phase as `form title state done/total`, and each agent as
 *  `label state: definitionId`. */
const outlineLines = (outline: WorkflowOutline) => outline.phases.map((phase) => ({
  phase: `${phase.form} ${workflowPhaseTitle(phase)} ${phase.state} ${phase.done}/${phase.total}${phase.failed > 0 ? ` ${phase.failed} failed` : ""}${phase.running > 0 ? ` ${phase.running} running` : ""}`,
  agents: phase.agents.map((agent) => `${agent.label} ${agent.state}: ${agent.definitionId}`),
}))

/** A phase of two named agents: one finished, and one that waits to know
 *  whether it is needed. The stored summary is what the tree writer keeps of
 *  a handoff that opens with `- ## Found it`. */
const twoAgents = {
  attemptsStatus: "loaded",
  attempts: [{ id: "investigate-1", definitionId: "investigate", briefId: "investigate", name: "Investigate", status: "completed", startedAt: 10, completedAt: 20, toolUses: 4 }],
  tree: { nodes: [
    { id: "build", kind: "phase", form: "parallel", phaseId: "build", label: "Build", parentId: null, disposition: "running" },
    { id: "build:investigate", kind: "agent", definitionId: "investigate", label: "Investigate", parentId: "build", disposition: "completed", attempts: 1, currentAttemptId: "investigate-1", evidence: { summary: "## Found it" } },
    { id: "build:fix", kind: "agent", definitionId: "fix", label: "Fix", parentId: "build", disposition: "conditional", attempts: 0 },
  ] },
} satisfies LoadedWorkflowView

const running = () => frontendView(startNext(startNext(wideControl(3))), wideBindings)
const parked = () => frontendView(interrupt(startNext(wideControl(3))), wideBindings)

/** Check the same fold that supplies the rows, not a second run of the workflow. */
function checkedOutline(view: LoadedWorkflowView, cut?: string): WorkflowOutline {
  const outline = workflowOutline(view, cut)
  const sum = (field: "done" | "total" | "failed" | "running") => outline.phases.reduce((total, phase) => total + phase[field], 0)
  expect(outline.progress).toMatchObject({ done: sum("done"), total: sum("total"), failed: sum("failed"), running: sum("running") })
  return outline
}

describe("the outline of a workflow", () => {
  it("shows each single phase as its own phase, and a parallel phase as one phase that lists its agents", () => {
    expect(outlineLines(checkedOutline(frontendView(phaseControl(false), phaseBindings(false))))).toEqual([
      { phase: "single implement queued 0/1", agents: ["implement queued: implement"] },
      { phase: "single review queued 0/1", agents: ["review queued: review"] },
      { phase: "single tail queued 0/1", agents: ["tail queued: tail"] },
    ])
    expect(outlineLines(checkedOutline(frontendView(phaseControl(true), phaseBindings(true))))).toEqual([
      { phase: "parallel build queued 0/2", agents: ["implement queued: implement", "review queued: review"] },
      { phase: "single tail queued 0/1", agents: ["tail queued: tail"] },
    ])
  })

  it("folds a stream of two phases over three items into two phases of three agents each, with no agents until the list reads its items", () => {
    const unexpanded = checkedOutline(frontendView(mapControl(), mapBindings)).phases.slice(1, 3)
    expect(unexpanded).toMatchObject([
      { key: `${MAP_GROUP}:phase:1`, form: "list", phaseId: "implement", agents: [], expanded: false, state: "queued", done: 0, total: 1 },
      { key: `${MAP_GROUP}:phase:2`, form: "list", phaseId: "review", agents: [], expanded: false, state: "queued", done: 0, total: 1 },
    ])
    const outline = checkedOutline(failedBranch())
    expect(outlineLines(outline).slice(1, 3)).toEqual([
      { phase: "list implement running 2/3 1 failed", agents: ["Item a done: implement", "Item b failed: implement", "Item c queued: implement"] },
      { phase: "list review running 2/3", agents: ["Item a done: review", "Item b skipped: review", "Item c waiting: review"] },
    ])
    expect(outline.phases[1]!.agents[0]).toMatchObject({ agentNodeId: stage(1, 1), detail: "done" })
    expect(outline.phases[2]!.agents.map(({ detail }) => detail)).toEqual(["done", "A required dependency cannot complete", "waiting for its implement"])
    const empty = checkedOutline(frontendView(wideControl(0), wideBindings))
    expect(outlineLines(empty).slice(0, 2)).toEqual([{ phase: "list implement queued 0/0", agents: [] }, { phase: "list review queued 0/0", agents: [] }])
    expect(empty.phases[0]?.expanded).toBe(true)
    expect(empty.progress).toMatchObject({ done: 0, total: 1 })
    expect(workflowSummaryText(empty.progress)).toBe("0/1 done · Review: 0 targets, join pending")
  })

  it("parks the interrupted agent but keeps it current without counting unfinished agents as done", () => {
    const view = parked()
    expect(outlineLines(workflowOutline(view, "interrupted", [{ attemptId: attemptOf(inputStage(1, 1)), sessionId: "member-1", operations: 0, interruptedAt: 1, duration: 0, revision: 0 }]))[0]).toEqual({
      phase: "list implement parked 0/3",
      agents: ["Target 1 of the survey with a deliberately long descriptive title parked: implement", "Target 2 of the survey with a deliberately long descriptive title queued: implement", "Target 3 of the survey with a deliberately long descriptive title queued: implement"],
    })
    const interrupted = checkedOutline(view, "interrupted")
    expect(interrupted.cut).toBe("interrupted")
    expect(interrupted.progress).toMatchObject({ done: 0, total: 7, failed: 0, current: { id: "input-mapped:node:1:item:1:phase:1:attempt:1" } })
    // The abort returns the started attempt to pending: a cut parks it, and
    // with no cut, as while a planned replacement's successor owes the run,
    // it runs on.
    const returned = { ...view, attempts: view.attempts.map((attempt) => attempt.id === attemptOf(inputStage(1, 1)) ? { ...attempt, startedAt: 1 } : attempt) }
    expect(outlineLines(workflowOutline(returned, "interrupted"))[0]?.agents[0]).toBe("Target 1 of the survey with a deliberately long descriptive title parked: implement")
    expect(outlineLines(workflowOutline(returned))[0]).toEqual({
      phase: "list implement running 0/3",
      agents: ["Target 1 of the survey with a deliberately long descriptive title running: implement", "Target 2 of the survey with a deliberately long descriptive title queued: implement", "Target 3 of the survey with a deliberately long descriptive title queued: implement"],
    })
  })

  it("shows an agent whose handoff was delivered with problems as done, with the problems before its summary", () => {
    const issues = [
      { path: "sources.4", message: "the item was left out because the list holds at most 2 items" },
      { path: "notes", message: "Expected a value with a length of at most 1" },
      { path: "title", message: "Missing key" },
      { path: "extra", message: "Missing key" },
    ]
    const view = frontendView(drive(phaseControl(false), () => ({ handoff: { summary: "Built it." }, issues })), phaseBindings(false))
    const outline = workflowOutline(view)
    expect(outline.progress.failed).toBe(0)
    expect(outline.phases[0]?.agents[0]).toMatchObject({
      state: "done",
      detail: "handoff did not pass its contract (4 problems: sources.4: the item was left out because the list holds at most 2 items; notes: Expected a value with a length of at most 1; title: Missing key; 1 more): Built it",
    })
  })

  it("reuses the fold until its attempt carriers change, and keeps running while a sibling is parked", () => {
    const view = running()
    const live = [{ attemptId: attemptOf(inputStage(1, 1)), sessionId: "member-1", operations: 4, interruptedAt: 39_000, duration: 0, revision: 0 }]
    const outline = workflowOutline(view, undefined, live)
    expect(workflowOutline(view, undefined, live)).toBe(outline)
    expect(outline.phases[0]).toMatchObject({ state: "running", agents: [{ state: "parked" }, { state: "running" }, { state: "queued" }] })
    expect(outlineLines(checkedOutline(view)).slice(0, 2)).toEqual([
      { phase: "list implement running 0/3 2 running", agents: ["Target 1 of the survey with a deliberately long descriptive title running: implement", "Target 2 of the survey with a deliberately long descriptive title running: implement", "Target 3 of the survey with a deliberately long descriptive title queued: implement"] },
      { phase: "list review queued 0/3", agents: ["Target 1 of the survey with a deliberately long descriptive title waiting: review", "Target 2 of the survey with a deliberately long descriptive title waiting: review", "Target 3 of the survey with a deliberately long descriptive title waiting: review"] },
    ])
  })

  it("reads each agent's live value once per fold, however many agents the run keeps", () => {
    /** The reads of live entries' attempt ids that one fold of `count` targets makes,
     *  with a live value for every attempt. */
    const reads = (count: number) => {
      const view = frontendView(startNext(wideControl(count)), wideBindings)
      let read = 0
      const entries = view.attemptsStatus === "loaded" ? view.attempts.map(({ id }, index) => ({
        get attemptId() {
          read += 1
          return id
        },
        sessionId: `member-${index}`,
        duration: 0,
        revision: 0,
      })) : []
      workflowOutline(view, undefined, entries)
      return { read, entries: entries.length }
    }
    for (const count of [3, 30]) {
      const { read, entries } = reads(count)
      expect(read).toBe(entries)
    }
  })

  it("makes each round of a repeat over a list phase its own phase, which carries its round, is named by the repeat, and is closed by its join", () => {
    const outline = checkedOutline(frontendView(dryControl(), dryBindings))
    expect(outline.phases.map(({ key, phaseId, round, name, state, join }) => [key, phaseId, round, name, state, join?.text])).toEqual([
      [`${dryRound(1)}:phase:1`, "finds", 1, "Hunt · round 1", "done", "2 results, 1 duplicate removed"],
      [`${dryRound(2)}:phase:1`, "finds", 2, "Hunt · round 2", "done", "1 result, 2 duplicates removed"],
      [`${dryRound(3)}:phase:1`, "finds", 3, "Hunt · round 3", "done", "0 results, 2 duplicates removed"],
      ["dry:node:2:phase", "report", undefined, "Report", "done", undefined],
    ])
    expect(outline.phases.flatMap(phase => phase.stop ?? [])).toEqual(["stopped: nothing left"])
    expect(workflowPhaseTitle(outline.phases[1]!)).toBe("finds · round 2")
    expect(workflowSummaryText(outline.progress)).toContain("round 3 of at most 3 · dry")
  })

  it("gives a voting list one row per vote, and reads a list with a failed item as failed once it settled", () => {
    const outline = checkedOutline(frontendView(findingsControl(), findingsBindings))
    const phase = (key: string) => outline.phases.find((candidate) => candidate.key === key)
    expect(phase(`${FINDINGS_REVIEWS}:phase:1`)).toMatchObject({ phaseId: "reviews", state: "failed", done: 3, total: 3, failed: 1, join: { text: "2 results, 1 duplicate removed, 1 failed", tone: "failed" } })
    expect(outlineLines(outline).find(({ phase: line }) => line.startsWith("list checks"))?.agents).toEqual(["Finding F1 done: checks", "Finding F2 done: checks"])
    expect(phase(`${FINDINGS_CHECKS}:phase:1`)?.join?.text).toBe("1 of 2 passed")
    expect(workflowSummaryText(outline.progress)).toBe("6/6 done, 1 failed · Review: 3/3 agents, 1 failed, joined, kept 2, dropped 1 · Verify: 2/2 agents, joined, passed 1 of 2")
  })

  it.each([
    ["top", 5, 7, "Best 5 of 12 results"],
    ["list-selection", 3, 5, "3 of 8 results selected"],
    ["dedupe", 4, 0, "4 results"],
  ] as const)("names the result of %s without repeating the round", (reducer, kept, dropped, result) => {
    const view = frontendView(dryControl(), dryBindings)
    const nodes = view.tree.nodes.map(node => node.kind === "phase" && node.join && node.round?.number === 3
      ? { ...node, join: { ...node.join, reducer, selection: { verb: "kept" as const, kept, dropped } } }
      : node.kind === "repeat" ? { ...node, loop: { ...node.loop, outcome: "bound" as const } } : node)
    expect(checkedOutline({ ...view, tree: { ...view.tree, nodes } }).phases[2]).toMatchObject({ join: { text: result }, stop: "stopped: limit of 3 rounds" })
  })

  it("reads a phase that runs only if needed as conditional, and as skipped once the run settled without it", () => {
    const control = debugControl()
    const launch = checkedOutline(frontendView(control, debugBindings))
    expect(outlineLines(launch).map(({ phase }) => phase)).toEqual(["single investigate queued 0/1", "single fix conditional 0/1", "single verify conditional 0/1"])
    expect(launch.progress.conditional).toBe(2)
    const settled = checkedOutline(frontendView(drive(control, () => ({ handoff: { summary: "" } })), debugBindings))
    expect(outlineLines(settled).map(({ phase }) => phase)).toEqual(["single investigate done 1/1", "single fix skipped 1/1", "single verify skipped 1/1"])
    expect(workflowSummaryText(settled.progress)).toBe("3/3 done")
    expect(settled.progress.completed.map(({ name }) => name)).toEqual(["Investigate"])
    expect(settled.progress.current).toBeUndefined()
  })

  it("shows the settled work of a finished agent beside an agent that runs only if needed", () => {
    const outline = checkedOutline(twoAgents)
    expect(outlineLines(outline)).toEqual([{ phase: "parallel build done 1/2", agents: ["investigate done: investigate", "fix conditional: fix"] }])
    expect(outline.phases[0]?.agents[0]).toEqual({ agentNodeId: "build:investigate", label: "investigate", attemptId: "investigate-1", definitionId: "investigate", state: "done", seat: { briefId: "investigate", definitionId: "investigate" }, startedAt: 10, completedAt: 20, detail: "Found it" })
  })

  it("gives each agent of a phase the brief and persona of its own attempt", () => {
    const security = { id: "reviewer-code-security", roles: ["reviewer-security", "reviewer"] }
    const view = {
      attemptsStatus: "loaded",
      attempts: [
        { id: "lint-1", definitionId: "lint", briefId: "lint", name: "Lint", status: "completed", startedAt: 1, completedAt: 2 },
        { id: "security-1", definitionId: "security", briefId: "review", persona: security, name: "Security", status: "running", startedAt: 1 },
      ],
      tree: { nodes: [
        { id: "gates", kind: "phase", form: "parallel", phaseId: "gates", label: "Gates", parentId: null, disposition: "running" },
        { id: "gates:lint", kind: "agent", definitionId: "lint", label: "Lint", parentId: "gates", disposition: "completed", attempts: 1, currentAttemptId: "lint-1" },
        { id: "gates:security", kind: "agent", definitionId: "security", label: "Security", parentId: "gates", disposition: "running", attempts: 1, currentAttemptId: "security-1" },
      ] },
    } satisfies LoadedWorkflowView
    expect(workflowOutline(view).phases[0]?.agents.map(({ seat }) => seat)).toEqual([
      { briefId: "lint", definitionId: "lint" },
      { briefId: "review", definitionId: "security", persona: security },
    ])
  })

  it("times a phase from the first start of its agents, and ends it only once every agent settled", () => {
    const view = failedBranch()
    const timed = { ...view, attempts: view.attempts.map((row, at) => ({ ...row, startedAt: 1_000 * (at + 1), ...(row.status === "completed" || row.status === "failed" ? { completedAt: 1_000 * (at + 1) + 500 } : {}) })) }
    const [plan, implement] = workflowOutline(timed).phases
    expect(plan).toMatchObject({ startedAt: 1_000, completedAt: 1_500 })
    const starts = implement!.agents.flatMap(({ startedAt }) => startedAt ?? [])
    expect(implement?.startedAt).toBe(Math.min(...starts))
    expect(implement).not.toHaveProperty("completedAt")
    const done = frontendView(dryControl(), dryBindings)
    const settled = { ...done, attempts: done.attempts.map((row, at) => ({ ...row, startedAt: at, completedAt: 100 + at })) }
    const [round] = workflowOutline(settled).phases
    const ends = round!.agents.flatMap(({ completedAt }) => completedAt ?? [])
    expect(round?.completedAt).toBe(Math.max(...ends))
  })
})

describe("a place in the outline", () => {
  it("finds the phase and the agent of an agent, and nothing for a node that is no agent", () => {
    const view = failedBranch()
    const outline = workflowOutline(view)
    expect(workflowAgentPlace(outline, stage(3, 2))).toMatchObject({ phase: { key: `${MAP_GROUP}:phase:2` }, agent: { agentNodeId: stage(3, 2) }, index: 2 })
    expect(workflowAgentPlace(outline, "mapped:node:1")).toMatchObject({ phase: { form: "single", phaseId: "plan" }, index: 0 })
    expect(workflowAgentPlace(outline, `${MAP_GROUP}:phase:1`)).toBeUndefined()
    expect(workflowAgentPlace(outline, "missing")).toBeUndefined()
    const agents = running()
    expect(workflowAgentPlace(workflowOutline(agents), inputStage(2, 1))).toMatchObject({ phase: { key: `${INPUT_GROUP}:phase:1` }, index: 1 })
  })
})
