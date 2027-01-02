import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { WorkflowCardSchema, type AgentGroupBlock, type WorkflowCard } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { workflowsProtocol } from "../../../../../../src/protocol/modules/workflows.js"
import { workflowCard, workflowCardHeaderParts, workflowCardLines, workflowCardNotice, workflowCardTime, workflowPlanAbsence, workflowViewCardStatus, type WorkflowCardChoices, type WorkflowCardLine } from "../../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import type { LoadedWorkflowView, WorkflowAgentLive, WorkflowTreeNode } from "../../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { FANOUT, FANOUT_COMPLETED, FANOUT_FAILED, fanoutView, REVIEW_KEYS, type FanoutFixture } from "./_workflow-card-fixtures.js"

type Status = AgentGroupBlock["status"]

const choose = (phases: readonly (readonly [string, "expanded" | "folded"])[], all: readonly string[] = []): WorkflowCardChoices => ({ phases: new Map(phases), all: new Set(all) })

const card = (view: LoadedWorkflowView, options: { readonly settled?: boolean; readonly cut?: string; readonly choices?: WorkflowCardChoices } = {}) =>
  workflowCard(workflowOutline(view, options.cut), { settled: options.settled ?? false, ...(options.choices === undefined ? {} : { choices: options.choices }) })

/** Each line as one readable string. */
function lineText(line: WorkflowCardLine): string {
  switch (line.kind) {
    case "notice": return `"${line.text}"`
    case "fold": return line.text
    case "phase": return [`${line.state} ${line.title}`, line.count, line.detail ? line.detail.text + (line.failure ?? "") : line.agentNames?.join(" · "), line.choice].filter((part) => part !== undefined).join(" | ")
    case "agent": return `  ${line.last ? "└" : "├"} ${line.state} ${line.label}${line.detail === undefined ? "" : ` | ${line.detail.text}`}`
    case "counted": return `  └ ${line.text}`
    case "bar": return `bar ${line.label.map(({ text }) => text).join(" · ")}`
  }
}

const lines = (outline: WorkflowCard, status: Status = "active", options: { readonly choices?: WorkflowCardChoices } = {}) =>
  workflowCardLines(outline, { status, live: [], ...(options.choices === undefined ? {} : { choices: options.choices }) }).map(lineText)

const fanout = (fixture: FanoutFixture, options: Parameters<typeof card>[1] = {}) => card(fanoutView(fixture), options)

/** The plan bar that ends the card's lines. */
function bar(outline: WorkflowCard, status: Status): Extract<WorkflowCardLine, { readonly kind: "bar" }> {
  const line = workflowCardLines(outline, { status, live: [] }).at(-1)
  if (line?.kind !== "bar") throw new Error("the card's lines end without a bar")
  return line
}

/** The state of one agent's line on the card, with the live values `live`. */
function agentState(outline: WorkflowCard, status: Status, agentNodeId: string, live: readonly WorkflowAgentLive[] = []): string | undefined {
  const line = workflowCardLines(outline, { status, live }).find((candidate) => candidate.kind === "agent" && candidate.agentNodeId === agentNodeId)
  return line?.kind === "agent" ? line.state : undefined
}

/** A plan of `count` single phases, the phase at `runningAt` running. */
function phasesView(count: number, runningAt: number): LoadedWorkflowView {
  const nodes = Array.from({ length: count }, (_, index): WorkflowTreeNode[] => {
    const id = `s${index + 1}`
    const disposition = index < runningAt ? "completed" : index === runningAt ? "running" : "pending"
    return [
      { id: `${id}:phase`, kind: "phase", form: "single", phaseId: id, label: `S${index + 1}`, parentId: null, disposition },
      { id, kind: "agent", definitionId: id, label: `S${index + 1}`, parentId: `${id}:phase`, attempts: 0, disposition },
    ]
  }).flat()
  return { attemptsStatus: "loaded", attempts: [], tree: { nodes } }
}

/** A plan of list phases that run at once, each with `agents` running
 *  agents over the items `f1`, `f2`, and so on. */
function listsView(agents: readonly number[]): LoadedWorkflowView {
  const nodes = agents.flatMap((count, position): WorkflowTreeNode[] => {
    const phaseId = `p${position + 1}`
    return [
      { id: `${phaseId}:phase`, kind: "phase", form: "list", phaseId, label: phaseId, parentId: null, disposition: "running", list: { id: phaseId, expanded: true } },
      ...Array.from({ length: count }, (_, index): WorkflowTreeNode => ({
        id: `${phaseId}:${index + 1}`, kind: "agent", definitionId: phaseId, label: phaseId, parentId: `${phaseId}:phase`, disposition: "running", attempts: 0,
        item: { nodeId: `${phaseId}:item:${index + 1}`, key: `f${index + 1}`, label: `f${index + 1}`, ordinal: index + 1, text: `f${index + 1}` },
      })),
    ]
  })
  return { attemptsStatus: "loaded", attempts: [], tree: { nodes } }
}

const agentLines = (outline: WorkflowCard) => outline.phases.map(({ agents }) => agents?.length ?? 0)

describe("the workflow card", () => {
  it("shows every phase from launch, a phase of named agents with its count and its agents' names", () => {
    expect(lines(fanout(FANOUT.launched))).toEqual([
      "queued scout",
      "queued probe",
      "queued check",
      "queued review",
      "queued gates | 0/2 | lint · typecheck",
      "queued report",
      "bar 0/7 done",
    ])
  })

  it("uses the same newest-call sentence on a running agent and a phase of one agent", () => {
    const call = { name: "Searched", detail: "workflowSeatPair in src/tui" }
    const before: WorkflowAgentLive = { attemptId: "lanes:1:probe-1", sessionId: "probe-session", operations: 0, duration: 0, revision: 0, runtimeActivity: "thinking" }
    const outline = workflowOutline(fanoutView(FANOUT.lanes))
    const lanes = workflowCard(outline, { settled: false })
    const scout = fanout(FANOUT.scout)
    const thinking = workflowCardLines(lanes, { status: "active", live: [before] })
    expect(thinking.find((line) => line.kind === "agent" && line.agentNodeId === "lanes:1:probe")).toMatchObject({ detail: { kind: "state", text: "Thinking" } })
    const singleBefore = workflowCardLines(scout, { status: "active", live: [{ ...before, attemptId: "scout-1" }] })
    expect(singleBefore.find((line) => line.kind === "phase")).toMatchObject({ detail: { text: "Thinking", tone: "muted" } })
    const single = workflowCardLines(scout, { status: "active", live: [{ attemptId: "scout-1", sessionId: "scout-session", operations: 1, duration: 0, revision: 1, activity: call }] })
    expect(single.find((line) => line.kind === "phase")).toMatchObject({ activity: call })
    const parallel = workflowCardLines(lanes, { status: "active", live: [{ attemptId: "lanes:1:probe-1", sessionId: "probe-session", operations: 1, duration: 0, revision: 1, activity: call }] })
    expect(parallel.find((line) => line.kind === "agent" && line.agentNodeId === "lanes:1:probe")).toMatchObject({ detail: { kind: "activity", tool: "Searched", text: "workflowSeatPair in src/tui" } })
    const full = workflowCardLines(workflowCard(outline, { settled: false, size: "full" }), { status: "active", outline, live: [] })
    expect(full.find((line) => line.kind === "phase" && line.title === "probe")).toMatchObject({ count: "2/3", chits: { running: 1 } })
    const inlineWithSeats = workflowCardLines(lanes, { status: "active", outline, live: [] })
    expect(inlineWithSeats.find((line) => line.kind === "phase" && line.title === "probe")).toMatchObject({ count: "2/3", expanded: true })
  })

  it("shows what a running agent's environment waits for in place of its last call, on an agent and on a phase of one agent", () => {
    const waiting: WorkflowAgentLive = { attemptId: "lanes:1:probe-1", sessionId: "probe-session", duration: 0, revision: 1, activity: { name: "Read", detail: "parser.ts" }, environmentWait: "Starting machine" }
    const lanes = (status: Status) => workflowCardLines(fanout(FANOUT.lanes), { status, live: [waiting] }).find((line) => line.kind === "agent" && line.agentNodeId === "lanes:1:probe")
    expect(lanes("active")).toMatchObject({ state: "running", detail: { kind: "state", text: "Starting machine" } })
    expect(lanes("interrupted")).toMatchObject({ state: "parked", detail: { kind: "state", text: "interrupted" } })
    const single = workflowCardLines(fanout(FANOUT.scout), { status: "active", live: [{ ...waiting, attemptId: "scout-1" }] }).find((line) => line.kind === "phase")
    expect(single).toMatchObject({ detail: { text: "Starting machine", tone: "muted" } })
    // A client draws the call in place of the detail, so the line carries none.
    expect(single).not.toHaveProperty("activity")
  })

  it.each([["thinking", "Thinking"], ["generating", "Generating"]] as const)("reads %s from the first delta of a response over a finished call and a held environment wait, on an agent and on a phase of one agent", (runtimeActivity, text) => {
    const live = (attemptId: string, patch: Partial<WorkflowAgentLive>): WorkflowAgentLive => ({ attemptId, sessionId: "probe-session", duration: 0, revision: 1, activity: { name: "Read", detail: "parser.ts" }, environmentWait: "Connecting to machine", ...patch })
    const agent = (patch: Partial<WorkflowAgentLive>) => workflowCardLines(fanout(FANOUT.lanes), { status: "active", live: [live("lanes:1:probe-1", patch)] }).find((line) => line.kind === "agent" && line.agentNodeId === "lanes:1:probe")
    const single = (patch: Partial<WorkflowAgentLive>) => workflowCardLines(fanout(FANOUT.scout), { status: "active", live: [live("scout-1", patch)] }).find((line) => line.kind === "phase")
    expect(agent({ runtimeActivity: "waiting" })).toMatchObject({ detail: { text: "Connecting to machine" } })
    expect(agent({ runtimeActivity })).toMatchObject({ detail: { kind: "state", text } })
    expect(single({ runtimeActivity })).toMatchObject({ detail: { text, tone: "muted" } })
    expect(single({ runtimeActivity })).not.toHaveProperty("activity")
    const call = { name: "Bash", detail: "bun test" }
    expect(agent({ runtimeActivity: "executing_tools", environmentWait: undefined, activity: call })).toMatchObject({ detail: { kind: "activity", tool: "Bash", text: "bun test" } })
    expect(single({ runtimeActivity: "executing_tools", environmentWait: undefined, activity: call })).toMatchObject({ activity: call })
  })

  it("marks an agent whose tools run elsewhere with one word while it runs, on an agent and on a phase of one agent", () => {
    const elsewhere: WorkflowAgentLive = { attemptId: "lanes:1:probe-1", sessionId: "probe-session", duration: 0, revision: 1, activity: { name: "Read", detail: "parser.ts" }, environmentLabel: "cloud" }
    const agent = (status: Status, live = elsewhere) => workflowCardLines(fanout(FANOUT.lanes), { status, live: [live] }).find((line) => line.kind === "agent" && line.agentNodeId === "lanes:1:probe")
    expect(agent("active")).not.toHaveProperty("environment")
    expect(workflowCardLines(fanout(FANOUT.lanes), { status: "active", live: [elsewhere] }).find(line => line.kind === "phase" && line.title === "probe")).toMatchObject({ environment: "cloud" })
    expect(agent("interrupted")).not.toHaveProperty("environment")
    const { environmentLabel: _label, ...atHome } = elsewhere
    expect(agent("active", atHome)).not.toHaveProperty("environment")
    const single = workflowCardLines(fanout(FANOUT.scout), { status: "active", live: [{ ...elsewhere, attemptId: "scout-1" }] }).find((line) => line.kind === "phase")
    expect(single).toMatchObject({ environment: "cloud", activity: { name: "Read", detail: "parser.ts" } })
  })

  it("shows settled join results beside the count at both sizes", () => {
    const outline = workflowOutline(fanoutView(FANOUT_COMPLETED))
    const phases = outline.phases.map((phase) => phase.phaseId === "gates" ? { ...phase, join: { text: "2 results", tone: "muted" as const } } : phase)
    const fullOutline = { ...outline, phases }
    const full = workflowCardLines(workflowCard(fullOutline, { settled: true, size: "full" }), { status: "completed", outline: fullOutline, live: [] })
    expect(full.find((line) => line.kind === "phase" && line.title === "gates")).toMatchObject({ count: "2/2", detail: { text: "2 results", tone: "muted" } })
    const inline = workflowCardLines(workflowCard(fullOutline, { settled: true }), { status: "completed", outline: fullOutline, live: [] })
    expect(inline.find((line) => line.kind === "phase" && line.title === "gates")).toMatchObject({ count: "2/2", detail: { text: "2 results", tone: "muted" } })
  })

  it("shows each phase of a stream with its agents as a tree, running ones first, and the agent that waits says what for", () => {
    const outline = fanout({ ...FANOUT.lanes, scout: { ...FANOUT.lanes.scout, summary: "The wait command exited `0` after 3m 4s; `gates/scout` exists" } })
    expect(lines(outline)).toEqual([
      "done scout | The wait command exited 0 after 3m 4s; gates/scout exists",
      "running probe | 2/3",
      "  ├ running api | Working",
      "  ├ done cli",
      "  └ done web",
      "running check | 0/3",
      "  ├ running cli | Working",
      "  ├ running web | Working",
      "  └ waiting api | waiting for its probe",
      "queued review",
      "queued gates | 0/2 | lint · typecheck",
      "queued report",
      "bar 3/11 done · 3 running",
    ])
  })

  it("lets a person choose the pair of an agent that has not started while its run can start it, and not once the run ended (PI-INTERACTION-170)", () => {
    const configures = (outline: WorkflowCard, status: Status) => workflowCardLines(outline, { status, live: [] })
      .flatMap((line) => (line.kind === "phase" || line.kind === "agent") && line.configures ? [line.kind === "phase" ? line.title : line.label] : [])
    const launched = fanout(FANOUT.launched)
    expect(configures(launched, "active")).toEqual(["scout", "report"])
    expect(configures(fanout(FANOUT.lanes), "error")).toContain("api")
    for (const ended of ["completed", "stopped", "cancelled"] as const) expect(configures(launched, ended)).toEqual([])
  })

  it("shows at most six agent lines for a phase, then a counted line of the rest by state", () => {
    const outline = fanout(FANOUT.reviews)
    expect(lines(outline).slice(3, 11)).toEqual([
      `running review | 3/14`,
      ...REVIEW_KEYS.slice(3, 8).map((key) => `  ├ running ${key} | Working`),
      `  ├ running ${REVIEW_KEYS[8]} | Working`,
      "  └ +8 more · 3 done · 5 running",
    ])
    const plan = bar(outline, "active")
    expect(plan.label.map(({ text }) => text)).toEqual(["10/24 done", "11 running"])
    // A narrow bar drops only the word `done`, so its words never mix short
    // and full forms.
    expect(plan.label.map(({ short }) => short)).toEqual(["10/24", "11 running"])
    expect(plan.counts).toEqual({ done: 10, failed: 0, running: 11, parked: 0, total: 24 })
  })

  it("groups models and placement independently across hidden agents, preserving machine waits", () => {
    const outline = workflowOutline(fanoutView(FANOUT.reviews))
    const phase = outline.phases[3]!
    const running = phase.agents.filter(agent => agent.state === "running")
    const draw = (mixedCloud: boolean, mixedModel: boolean) => {
      const live = running.map(({ attemptId }, i) => ({
        attemptId: attemptId!, sessionId: String(i), duration: 0, revision: 1,
        ...(!mixedCloud || i !== running.length - 1 ? { environmentLabel: "cloud" } : {}),
        environmentWait: "Starting machine",
      }))
      const modelLabel = (id: string) => mixedModel && id === running.at(-1)!.agentNodeId ? "model low" : "model high"
      const rows = workflowCardLines(workflowCard(outline, { settled: false }), { status: "active", outline, live, modelLabel })
      return [rows.find(row => row.kind === "phase" && row.key === phase.key), rows.find(row => row.kind === "agent" && row.phaseKey === phase.key)]
    }
    const [shared, waiting] = draw(false, false)
    expect(shared).toMatchObject({ environment: "cloud", model: "model high" })
    expect(waiting).toMatchObject({ detail: { text: "Starting machine" } })
    expect(waiting).not.toHaveProperty("environment")
    expect(waiting).not.toHaveProperty("model")
    const [mixed, first] = draw(true, false)
    expect(mixed).not.toHaveProperty("environment")
    expect(first).toMatchObject({ environment: "cloud" })
    expect(draw(false, true)[1]).toMatchObject({ model: "model high" })
  })

  it("shows at most ten agent lines in all, taking one from the phase with the most, the later on a tie, and never fewer than two", () => {
    expect(agentLines(card(listsView([30, 30])))).toEqual([5, 5])
    expect(agentLines(card(listsView([30, 30, 30])))).toEqual([4, 3, 3])
    expect(agentLines(card(listsView([8, 8, 8, 8, 8, 8])))).toEqual([2, 2, 2, 2, 2, 2])
    expect(agentLines(card(listsView([4, 4])))).toEqual([4, 4])
  })

  it("shows the agent a counted line would stand for, so a phase of two agents always shows both", () => {
    expect(agentLines(card(listsView([7])))).toEqual([7])
    expect(lines(fanout(FANOUT.gates)).slice(4, 7)).toEqual(["running gates | 1/2", "  ├ running typecheck | Working", "  └ done lint"])
  })

  it("parks the agents an interrupt holds, in their lines and in the counted line, and the card's live status wins over the fold", () => {
    const interrupted = fanout(FANOUT.reviews, { cut: "interrupted" })
    const paused = lines(interrupted, "paused")
    expect(paused.slice(3, 5)).toEqual([`parked review | 3/14`, `  ├ parked ${REVIEW_KEYS[3]} | interrupted`])
    expect(paused[10]).toBe("  └ +8 more · 3 done · 5 interrupted")
    expect(bar(interrupted, "paused").label.map(({ text }) => text)).toEqual(["10/24 done", "11 interrupted"])
    // Once the cut settles, every agent it cut still reads parked.
    const settledCut = fanout(FANOUT.reviewsCut, { cut: "interrupted" })
    expect(lines(settledCut, "paused")[4]).toBe(`  ├ parked ${REVIEW_KEYS[3]} | interrupted`)
    // A resumed run reads running before its durable status catches up.
    expect(lines(interrupted, "active")[4]).toBe(`  ├ running ${REVIEW_KEYS[3]} | Working`)
    expect(bar(interrupted, "active").counts).toMatchObject({ running: 11, parked: 0 })
    // In a run that goes on, an agent that its own interrupt holds counts
    // as interrupted on the bar, as on its phase line and in the agent
    // view's band, and the rest count as running.
    const reviews = fanout(FANOUT.reviews)
    const held = bar({ ...reviews, running: 10, parked: 1 }, "active")
    expect(held.counts).toMatchObject({ running: 10, parked: 1 })
    expect(held.label.map(({ text }) => text)).toEqual(["10/24 done", "10 running", "1 interrupted"])
    const review = "reviews:4:review"
    expect(agentState(reviews, "paused", review)).toBe("parked")
    expect(agentState(reviews, "active", review)).toBe("running")
    // An agent that its own interrupt holds stays parked in a running card.
    const own: WorkflowAgentLive = { attemptId: `${review}-1`, sessionId: "review-session", duration: 0, revision: 1, interruptedAt: 1 }
    expect(agentState(interrupted, "active", review, [own])).toBe("parked")
  })

  it("reads a run that a planned replacement paused as running while its successor owes the continuation, with every agent that the cut returned to pending running", () => {
    expect(workflowViewCardStatus("paused", { continuationOwed: true }, false)).toBe("active")
    expect(workflowViewCardStatus("paused", { continuationOwed: true }, true)).toBe("paused")
    expect(workflowViewCardStatus("paused", {}, false)).toBe("paused")
    expect(lines(fanout(FANOUT.reviewsCut), "active")[4]).toBe(`  ├ running ${REVIEW_KEYS[3]} | Working`)
  })

  it("counts a phase's time only while its run was active, so a resume hours later adds none of the wait", () => {
    // The run worked from launch until an interrupt at 600s and was resumed at 4000s.
    const timed = (streamingStartedAt: number | null) => workflowCard(workflowOutline(fanoutView(FANOUT.gates), undefined, undefined, { activeIntervals: [{ start: 0, end: 600_000 }], streamingStartedAt }), { settled: false })
    const phase = (outline: WorkflowCard, id: string) => workflowCardLines(outline, { status: "active", live: [] }).find((line): line is Extract<WorkflowCardLine, { readonly kind: "phase" }> => line.kind === "phase" && line.title === id)!
    const frozen = timed(null)
    // A settled phase counts its span: the scout ran from 0s to 184s.
    expect(workflowCardTime(phase(frozen, "scout"), 9_000_000)).toBe("3m 4s")
    // The gates started at 580s, so 20s of their span fell before the
    // interrupt, and the wait adds nothing.
    expect(workflowCardTime(phase(frozen, "gates"), 9_000_000)).toBe("20s")
    // While the interrupt holds the phase, its line shows the frozen time.
    expect(workflowCardTime({ ...phase(frozen, "gates"), state: "parked" }, 9_000_000)).toBe("20s")
    // After the resume the time goes on from 20s.
    expect(workflowCardTime(phase(timed(4_000_000), "gates"), 4_010_000)).toBe("30s")
    // A phase with no run activity yet has no time.
    expect(workflowCardTime(phase(fanout(FANOUT.gates), "gates"), 4_010_000)).toBe("")
  })

  it("says what each phase did once the run settled, and keeps a failed agent's line under its phase", () => {
    const failed = fanout(FANOUT_FAILED, { settled: true })
    expect(workflowCardLines(failed, { status: "error", live: [] }).find(line => line.kind === "phase" && line.title === "review")).toMatchObject({ chits: { done: 13, failed: 1, total: 14 }, expanded: false })
    expect(lines(failed, "error")).toEqual([
      "done scout | The wait command exited 0 after 3m 4s; gates/scout exists",
      "done probe | 3/3",
      "done check | 3/3 | 3 results",
      "failed review | 13/14 | 13 results, 1 failed",
      "  └ failed db.ts | the step ended without a handoff",
      "skipped gates | 0/2 | skipped",
      "skipped report | skipped",
      "bar 23/24 done · 1 failed",
    ])
    // A failed agent is finished but not done, so the bar counts it failed.
    expect(bar(failed, "error").counts).toEqual({ done: 23, failed: 1, running: 0, parked: 0, total: 24 })
    expect(lines(fanout(FANOUT_COMPLETED, { settled: true }), "completed").slice(4, 6)).toEqual(["done gates | 2/2", "done report | The report gate file exists, so the wait exited 0"])
  })

  it("reads the work a Stop cut as skipped, and its phase counts the finished agents against the stopped ones", () => {
    const stopped = fanout(FANOUT.reviews, { settled: true, cut: "stopped" })
    expect(lines(stopped, "stopped").slice(3)).toEqual(["skipped review | 3/14 | 11 stopped", "skipped gates | 0/2 | not started", "skipped report | not started", "bar 10/24 done"])
    // A list's failed agent counts as finished, as its join counts it, and
    // its line stays under the phase (T12).
    const reviews = REVIEW_KEYS.map((key, index) => key === "db.ts" ? { disposition: "failed" as const, startedAt: 500, completedAt: 560, reason: "Type check failed. It expects a Pool.\nSee db.ts:42." }
      : index < 9 ? { disposition: "completed" as const, startedAt: 500, completedAt: 569 } : { disposition: "running" as const, startedAt: 507 })
    expect(lines(fanout({ ...FANOUT.reviews, reviews }, { settled: true, cut: "stopped" }), "stopped").slice(3, 5)).toEqual(["skipped review | 8/14 | 5 stopped", "  └ failed db.ts | Type check failed"])
    // Lane 1 probes while its check waits for it; lane 2 probed.
    const lanes = fanout(FANOUT.lanes)
    expect(agentState(lanes, "stopped", "lanes:1:probe")).toBe("skipped")
    expect(agentState(lanes, "cancelled", "lanes:1:check")).toBe("skipped")
    expect(agentState(lanes, "stopped", "lanes:2:probe")).toBe("done")
  })

  it("holds a person's choice across progress, and lists an expanded settled phase in item order", () => {
    const folded = choose([["reviews:phase:1", "folded"]])
    expect(lines(fanout(FANOUT.reviews, { choices: folded }), "active", { choices: folded }).slice(3, 5)).toEqual([`running review | 3/14 | ${REVIEW_KEYS.join(" · ")} | folded`, "queued gates | 0/2 | lint · typecheck"])
    const expanded = choose([["reviews:phase:1", "expanded"]])
    const completed = lines(fanout(FANOUT_COMPLETED, { settled: true, choices: expanded }), "completed", { choices: expanded })
    expect(completed.slice(3, 11)).toEqual([
      "done review | 14/14 | 14 results | expanded",
      ...REVIEW_KEYS.slice(0, 5).map((key) => `  ├ done ${key} | Reviewed ${key}`),
      `  ├ done ${REVIEW_KEYS[5]} | Reviewed ${REVIEW_KEYS[5]}`,
      "  └ +8 more · 8 done",
    ])
    // The phase stays expanded once its agents settle, while the run goes on.
    expect(lines(fanout(FANOUT.gates, { choices: expanded }), "active", { choices: expanded })[4]).toBe(`  ├ done ${REVIEW_KEYS[0]} | Reviewed ${REVIEW_KEYS[0]}`)
  })

  it("lists every agent of a phase whose counted line a person selected, outside the caps", () => {
    const all = choose([["reviews:phase:1", "expanded"]], ["reviews:phase:1"])
    const outline = fanout(FANOUT_COMPLETED, { settled: true, choices: all })
    expect(outline.phases[3]?.agents?.map(({ label }) => label)).toEqual([...REVIEW_KEYS])
    expect(outline.phases[3]?.agentsMore).toBeUndefined()
  })

  it("gives each agent of a phase the brief and persona of its own attempt", () => {
    const view = fanoutView(FANOUT.reviews)
    const attempts = view.attempts.map((attempt) => attempt.id === "reviews:4:review-1" ? { ...attempt, briefId: "review-strict", persona: { id: "skeptic", roles: ["skeptic", "reviewer"] } }
      : attempt.id === "reviews:5:review-1" ? { ...attempt, persona: { id: "pragmatist", roles: ["pragmatist"] } } : attempt)
    const agents = card({ ...view, attempts }).phases[3]?.agents ?? []
    expect(agents.slice(0, 3).map(({ label, briefId, persona }) => ({ label, briefId, persona }))).toEqual([
      { label: REVIEW_KEYS[3], briefId: "review-strict", persona: "skeptic" },
      { label: REVIEW_KEYS[4], briefId: undefined, persona: "pragmatist" },
      { label: REVIEW_KEYS[5], briefId: undefined, persona: undefined },
    ])
  })

  it("shows at most eight phase lines, keeping the running phase with the finished one before it and folding the rest", () => {
    expect(lines(card(phasesView(20, 10))).slice(0, -1)).toEqual(["✓ 9 done", "done s10", "running s11 | Working", "queued s12", "queued s13", "queued s14", "queued s15", "○ 5 more"])
    const settled = lines(card(phasesView(20, 20), { settled: true }), "completed").slice(0, -1)
    expect(settled).toHaveLength(8)
    expect(settled.at(-1)).toBe("done s20")
    expect(lines(card(phasesView(8, 2))).slice(0, -1)).toHaveLength(8)
  })

  it("starts a section at its first visible phase on the wire card and the full plan", () => {
    const view = phasesView(20, 10)
    const nodes = view.tree.nodes.map(node => node.kind === "phase" && ["s9", "s10", "s11"].includes(node.phaseId) ? { ...node, section: "review" } : node)
    const patch = Schema.decodeUnknownSync(workflowsProtocol.domains[1].patch)({ kind: "workflow_view.updated", workflowView: { ...view, tree: { nodes } } })
    if (patch.kind !== "workflow_view.updated" || patch.workflowView.attemptsStatus !== "loaded") throw new Error("Expected a loaded plan")
    const outline = workflowOutline(patch.workflowView)
    for (const size of ["inline", "full"] as const) {
      const plan = workflowCard(outline, { settled: false, size })
      const codec = WorkflowCardSchema
      const received = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(plan))
      const drawn = workflowCardLines(received, { status: "active", live: [] })
      const phases = drawn.filter(line => line.kind === "phase")
      expect(phases.filter(line => line.sectionStart).map(line => line.title)).toEqual([size === "inline" ? "s10" : "s9"])
      expect(phases.filter(line => line.section === "review").map(line => line.title)).toEqual(size === "inline" ? ["s10", "s11"] : ["s9", "s10", "s11"])
      expect(drawn.map(lineText)).toEqual(lines(workflowCard(workflowOutline(view), { settled: false, size })))
    }
  })

  it("keeps expanded and counted agents under the section of their phase", () => {
    const view = listsView([10, 2, 1])
    const nodes = view.tree.nodes.map(node => node.kind === "phase" && node.phaseId !== "p3" ? { ...node, section: "verify" } : node)
    const drawn = workflowCardLines(card({ ...view, tree: { nodes } }), { status: "active", live: [] })
    expect(drawn.find(line => line.kind === "counted")).toMatchObject({ section: "verify", expands: true })
    expect(drawn.filter(line => line.kind === "agent" && line.section === "verify")).toHaveLength(8)
  })
})

describe("the workflow card's header", () => {
  it("names only the state and the time", () => {
    const parts = (block: Parameters<typeof workflowCardHeaderParts>[0]) => workflowCardHeaderParts(block, 10_000).map(({ text }) => text)
    expect(parts({ status: "active", duration: 900 })).toEqual([])
    expect(parts({ status: "completed", duration: 999 })).toEqual(["Completed"])
    expect(parts({ status: "completed", duration: 1999 })).toEqual(["Completed", "1s"])
    expect(workflowCardTime({ state: "running", activeMs: 999 }, 1000)).toBe("")
    expect(parts({ status: "active", duration: 1000, activeStartedAt: 5000 })).toEqual(["6s"])
    expect(parts({ status: "paused", pausedBy: "person", duration: 571_000 })).toEqual(["Interrupted", "9m 31s"])
    expect(parts({ status: "error", duration: 662_000 })).toEqual(["Failed", "11m 2s"])
    expect(parts({ status: "completed", duration: 686_000 })).toEqual(["Completed", "11m 26s"])
  })
})

describe("workflowCardNotice", () => {
  const held = { startsHeld: true as const, admittedActions: ["workflow.interrupt", "workflow.resume"] }
  const running = fanout(FANOUT.reviews)
  const failing = fanout(FANOUT.reviewsFailing)
  it("says that an interrupt holds agents while others run, and what Resume starts (PI-INTERACTION-240)", () => {
    expect(workflowCardNotice(held, { status: "active" }, running)).toBe("An interrupt holds the agents still to start. Resume starts them.")
    expect(workflowCardNotice(held, { status: "active" }, failing)).toBe("An interrupt holds the agents still to start. Resume starts them and runs failed agents again.")
  })
  it("says nothing of a hold for a run that holds no start, that is interrupted as a whole, or that ended", () => {
    expect(workflowCardNotice({ admittedActions: held.admittedActions }, { status: "active" }, running)).toBeUndefined()
    expect(workflowCardNotice({ admittedActions: held.admittedActions }, { status: "active" }, failing)).toBeUndefined()
    expect(workflowCardNotice(held, { status: "paused" }, running)).toBeUndefined()
    expect(workflowCardNotice(held, { status: "stopped" }, running)).toBeUndefined()
  })
  it("names a changed definition or saved progress that cannot run before a hold, because Resume alone does not start the agents then", () => {
    expect(workflowCardNotice({ ...held, definitionDrift: { workflowDefinitionId: "implement", changes: [] } }, { status: "active" }, running)).toContain("its definition changed after it started")
    expect(workflowCardNotice({ ...held, admittedActions: ["workflow.restart"] }, { status: "active" }, running)).toContain("Restart runs it again")
  })
})

describe("workflowPlanAbsence", () => {
  const restart = { kind: "workflow" as const, admittedActions: ["workflow.restart", "session.delete"] }
  it("states in place of the plan why saved progress that cannot run waits, and what Restart does, before the run settles", () => {
    expect(workflowPlanAbsence(restart, { status: "pending" })).toEqual({ text: "This workflow's saved progress cannot run. Restart runs it again from its recorded request.", notice: true })
  })
  it("says that a settled run's plan is unavailable, and says nothing while a run that has no notice starts", () => {
    expect(workflowPlanAbsence(undefined, { status: "completed" })).toEqual({ text: "This workflow's plan is unavailable.", notice: false })
    expect(workflowPlanAbsence(undefined, { status: "active" })).toBeUndefined()
  })
  it("leaves a run with a plan, and a launch that failed before it ran, to their own lines", () => {
    expect(workflowPlanAbsence(restart, { status: "paused", card: workflowCard(workflowOutline(fanoutView(FANOUT.scout)), { settled: false }) })).toBeUndefined()
    expect(workflowPlanAbsence(restart, { status: "error", failure: { message: "Unknown source" } })).toBeUndefined()
  })
})

describe("a forked chat's copy of a card", () => {
  it("opens the agents of a run that still exists, and does nothing else", () => {
    const acts = (copy?: { readonly linked: boolean }) => {
      const drawn = workflowCardLines(fanout(FANOUT.reviews), { status: "interrupted", live: [], copy })
      return {
        opens: drawn.some((line) => (line.kind === "phase" || line.kind === "agent") && line.opens),
        other: drawn.some((line) => line.kind === "counted" ? line.expands : line.kind === "phase" ? line.toggles || line.configures : line.kind === "agent" && line.configures),
      }
    }
    expect(acts()).toEqual({ opens: true, other: true })
    expect(acts({ linked: true })).toEqual({ opens: true, other: false })
    expect(acts({ linked: false })).toEqual({ opens: false, other: false })
    // An agent that the interrupt holds reads as it does on the source's card.
    expect(lines(fanout(FANOUT.reviews), "interrupted")).toEqual(lines(fanout(FANOUT.reviews), "paused"))
  })
})
