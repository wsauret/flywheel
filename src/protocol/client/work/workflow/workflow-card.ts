/**
 * The workflow card at both sizes: the bounded fold of the plan that the
 * card's summary reader ships on the inline card's block, the whole plan
 * that the full-size card shows, the lines that the terminal and the web
 * client draw from either, and the words of one agent's line. The reader
 * folds with the same {@link workflowCard} that a client runs over the
 * workflow view, so the two cannot disagree.
 */

import { isAgentInFlight, type AgentGroupBlock, type ToolPresentation, type WorkflowAgentState, type WorkflowCard } from "../../../../infra/substrate/events/output-blocks.js"
import { isRespondingActivity, type FrontendActivity, type WorkflowDefinitionDrift } from "../../../runtime/app-service-types.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../session/workflow-view-protocol-types.js"
import { workflowDriftExplanation } from "./workflow-drift-copy.js"
import { childCardFinal, presentedWorkflowState, runStatusLabel, workflowParked, workflowStateLabel, CONDITIONAL_PHASE_LABEL, type ControlRow, type WorkflowStateRow } from "../session-controls.js"
import { markdownPreview } from "../markdown-preview.js"
import { formatActivity, formatElapsed } from "../../format.js"
import { activeTimeMs } from "../session-time.js"
import { summaryLine } from "../../../../infra/substrate/output/text/summary-line.js"
import { workflowUnitCounts, type WorkflowUnitCounts } from "./workflow-chits.js"
import { workflowPhaseTitle, workflowResultCount, workflowSection, type WorkflowSection, type WorkflowActiveTime, type WorkflowAgentSeat, type WorkflowOutline, type WorkflowPhase, type WorkflowPhaseAgent } from "./workflow-outline.js"
import type { SummaryPart } from "./workflow-progress.js"

/** The most phase lines the inline card shows, its fold lines included. */
const CARD_PHASE_LINES = 8
/** The most agent lines one phase shows before its counted line. */
const CARD_AGENT_LINES = 6
/** The most agent lines the inline card shows in all. */
const CARD_AGENT_TOTAL = 10
/** The fewest agent lines a shrink leaves a phase that shows agents. */
const CARD_AGENT_MIN = 2

type CardPhase = WorkflowCard["phases"][number]
type CardAgent = NonNullable<CardPhase["agents"]>[number]
type CardStatus = AgentGroupBlock["status"]

function settledState(state: WorkflowAgentState): boolean {
  return state === "done" || state === "failed" || state === "skipped"
}

function notStarted(state: WorkflowAgentState): boolean {
  return state === "waiting" || state === "queued" || state === "conditional"
}

/** Whether an agent has started, so its line opens its agent view. */
export function workflowAgentOpens(agent: { readonly state: WorkflowAgentState; readonly startedAt?: number }): boolean {
  return agent.startedAt !== undefined || (!notStarted(agent.state) && agent.state !== "skipped")
}

/** Whether a person can still choose the model and effort of a run's
 *  agents: a failed or paused run can resume, but a completed run is
 *  history (PI-INTERACTION-022), and a cancelled or stopped one starts none
 *  of the agents it has not started. */
export function workflowRunConfigurable(status: CardStatus): boolean {
  return !childCardFinal(status)
}

/** Whether a selection of an agent opens the run's model settings at its
 *  record: an agent that has not started, while its run can still start
 *  it (PI-INTERACTION-170). */
function workflowAgentConfigures(agent: { readonly state: WorkflowAgentState; readonly startedAt?: number }, status: CardStatus): boolean {
  return workflowRunConfigurable(status) && notStarted(agent.state) && !workflowAgentOpens(agent)
}

/** The quiet column of an agent's line: the response or the newest call of a
 *  running agent, what it handed off once it finished, why it failed or was skipped, or
 *  the state it holds before it runs, such as `interrupted`, `waiting for
 *  its probe`, or `if needed`. */
export type WorkflowAgentDetail = EnvironmentMark & (
  | { readonly kind: "activity"; readonly tool: string; readonly text: string }
  | { readonly kind: "summary"; readonly text: string }
  | { readonly kind: "reason"; readonly text: string }
  | { readonly kind: "state"; readonly text: string }
)

/** The word that leads the quiet column of a running agent whose tools do not run on the project's computer. */
interface EnvironmentMark { readonly environment?: string }
export function environmentMark({ environmentLabel }: { readonly environmentLabel?: string | undefined }): EnvironmentMark {
  return environmentLabel === undefined ? {} : { environment: environmentLabel }
}

/** What a running agent does now, as its session and its environment state it. */
interface RunningAgentReading {
  readonly activity?: ToolPresentation | undefined
  readonly runtimeActivity?: FrontendActivity | undefined
  readonly environmentWait?: string | undefined
}

/** What a running agent's line reads: Thinking or Generating from the first
 *  delta of a response, else what its environment waits for, such as its
 *  machine, else its newest call, and its live activity before the first. */
function runningDetail({ activity, runtimeActivity, environmentWait }: RunningAgentReading): Extract<WorkflowAgentDetail, { kind: "activity" | "state" }> {
  if (isRespondingActivity(runtimeActivity)) return { kind: "state", text: formatActivity(runtimeActivity) }
  if (environmentWait !== undefined) return { kind: "state", text: environmentWait }
  return activity === undefined ? { kind: "state", text: formatActivity(runtimeActivity) } : { kind: "activity", tool: activity.name, text: activity.detail }
}

/** What the quiet column of an agent's line reads (`runningDetail` while it
 *  runs). `cut` is the run's cut word, which a parked agent reads. A parent
 *  agent reads the same words in its address lines. */
export function workflowAgentDetail(agent: RunningAgentReading & { readonly state: WorkflowAgentState; readonly detail?: string; readonly environmentLabel?: string | undefined }, cut: string | undefined): WorkflowAgentDetail | undefined {
  switch (agent.state) {
    case "running": return { ...environmentMark(agent), ...runningDetail(agent) }
    case "done": return agent.detail === undefined ? undefined : { kind: "summary", text: markdownPreview(agent.detail) }
    case "failed":
    case "skipped": return agent.detail === undefined ? undefined : { kind: "reason", text: agent.detail }
    case "parked": return { kind: "state", text: cut ?? "interrupted" }
    case "conditional": return { kind: "state", text: CONDITIONAL_PHASE_LABEL }
    case "waiting": return agent.detail === undefined ? undefined : { kind: "state", text: agent.detail }
    case "queued": return undefined
  }
}

/** An agent's time in its agent view: the time its session worked, which
 *  runs to `now` while it works, or nothing before it started. */
export function workflowAgentFigures(agent: WorkflowActiveTime, now: number): string {
  const elapsed = agent.activeMs === undefined ? 0 : activeTimeMs(agent.activeMs, agent.activeStartedAt, now)
  return elapsed < 1000 ? "" : formatElapsed(elapsed)
}

/** Whether a card's run has ended: completed, failed, or stopped. The card
 *  then keeps its box, and each line says what its phase did. */
export function workflowCardSettled(status: CardStatus): boolean {
  return status === "completed" || status === "error" || status === "stopped" || status === "cancelled"
}

/** The word that parks the agents a cut holds, in the words of the card's
 *  own state, or nothing while the run goes on. A completed or failed run
 *  has no agent to park. A Cancel names who canceled the run, as the card's
 *  header does. */
export function workflowCardCut(status: CardStatus): string | undefined {
  switch (status) {
    case "paused":
    case "interrupted": return "interrupted"
    case "stopped": return "canceled"
    case "cancelled": return "canceled by the parent"
    default: return undefined
  }
}

/** The result beside the phase count. A canceled list excludes failed agents from its remaining work. */
function phaseDetail(phase: WorkflowPhase, cut: string): CardPhase["detail"] {
  const agent = phase.agents[0]
  switch (phase.state) {
    case "done": {
      if (phase.form === "single") {
        const summary = agent?.detail ?? ""
        return summary === "" ? undefined : { text: summary, tone: "muted" }
      }
      const result = phase.join ?? phase.coverage
      if (result !== undefined) return { text: result.text, tone: result.tone === "failed" ? "failed" : "muted" }
      return undefined
    }
    case "failed":
      if (phase.form === "single") return { text: summaryLine(agent?.detail ?? "") || "failed", tone: "failed" }
      return { text: phase.join?.text ?? `${phase.failed} failed`, tone: "failed" }
    case "skipped": return { text: "skipped", tone: "muted" }
    case "parked":
    case "running": return { text: phase.form === "single" ? cut : `${phase.total - phase.done} ${cut}`, tone: "muted" }
    case "waiting":
    case "queued":
    case "conditional": return { text: "not started", tone: "muted" }
  }
}

/** The active time of an agent or a phase, without its absent parts. */
function activeTime(item: WorkflowActiveTime): WorkflowActiveTime {
  return {
    ...(item.activeMs === undefined ? {} : { activeMs: item.activeMs }),
    ...(item.activeStartedAt === undefined ? {} : { activeStartedAt: item.activeStartedAt }),
  }
}

function cardAgent(agent: WorkflowPhaseAgent): CardAgent {
  const briefId = agent.seat === undefined || agent.seat.briefId === agent.definitionId ? undefined : agent.seat.briefId
  return {
    agentNodeId: agent.agentNodeId,
    ...(agent.attemptId === undefined ? {} : { attemptId: agent.attemptId }),
    label: agent.label,
    ...(briefId === undefined ? {} : { briefId }),
    ...(agent.seat?.persona === undefined ? {} : { persona: agent.seat.persona.id }),
    state: agent.state,
    ...(agent.startedAt === undefined ? {} : { startedAt: agent.startedAt }),
    ...activeTime(agent),
    ...(agent.detail === undefined ? {} : { detail: agent.state === "done" ? agent.detail : summaryLine(agent.detail) }),
  }
}

/** The order in which a phase that needs attention shows its agents:
 *  failed ones, then those an interrupt holds, then the longest running,
 *  then the rest in item order. */
function attentionRank(agent: WorkflowPhaseAgent): number {
  switch (agent.state) {
    case "failed": return 0
    case "parked": return 1
    case "running": return 2
    default: return 3
  }
}

function attentionOrder(agents: readonly WorkflowPhaseAgent[]): readonly WorkflowPhaseAgent[] {
  return agents.map((agent, position) => ({ agent, position }))
    .toSorted((a, b) => attentionRank(a.agent) - attentionRank(b.agent)
      || (attentionRank(a.agent) === 2 ? (a.agent.startedAt ?? Infinity) - (b.agent.startedAt ?? Infinity) : 0)
      || a.position - b.position)
    .map(({ agent }) => agent)
}

/** A person's choices on a card, which hold until the person changes them:
 *  the phases they expanded or folded, and the phases whose counted line
 *  they selected, which list every agent in place. */
export interface WorkflowCardChoices {
  readonly phases: ReadonlyMap<string, "expanded" | "folded">
  readonly all: ReadonlySet<string>
}

const NO_CHOICES: WorkflowCardChoices = { phases: new Map(), all: new Set() }

function phaseExpanded(state: WorkflowAgentState | undefined, settled: boolean, choice: "expanded" | "folded" | undefined): boolean {
  return choice === undefined ? !settled && (state === "running" || state === "parked") : choice === "expanded"
}

/** The choices after a person selects a phase line or a counted line of
 *  `card`. A counted line lists every agent of its phase in place. A phase
 *  line folds a phase that shows its agents and expands a folded one; with
 *  no choice yet, a phase shows its agents while one of them runs or an
 *  interrupt holds it. */
export function workflowCardChoice(current: WorkflowCardChoices | undefined, selected: { readonly kind: "phase" | "counted"; readonly key: string }, card: WorkflowCard | undefined, status: CardStatus): WorkflowCardChoices {
  const { phases, all } = current ?? NO_CHOICES
  if (selected.kind === "counted") return { phases: new Map([...phases, [selected.key, "expanded"]]), all: new Set([...all, selected.key]) }
  const phase = card?.phases.find(({ key }) => key === selected.key)
  const expanded = phaseExpanded(phase?.state, workflowCardSettled(status), phases.get(selected.key))
  return {
    phases: new Map([...phases, [selected.key, expanded ? "folded" : "expanded"]]),
    all: new Set([...all].filter((key) => key !== selected.key)),
  }
}

/** Where a workflow run stands, as a view without a card block reads it
 *  from the workflow's view state, its held row, and its agents' live
 *  values: whether an interrupt parks it (`workflowParked`), the status its
 *  card shows (`workflowViewCardStatus`), and the state its phase line names
 *  (`workflowStateLabel`). Every such view of a run reads this one reading. */
export interface WorkflowRunState {
  readonly parked: boolean
  readonly status: CardStatus
  readonly label: string | undefined
}

export function workflowRunState(state: LoadedWorkflowView["state"] | undefined, row: (ControlRow & WorkflowStateRow) | null | undefined, live: readonly WorkflowAgentLive[]): WorkflowRunState {
  const parked = workflowParked(live, row)
  return { parked, status: workflowViewCardStatus(state, row, parked), label: workflowStateLabel(state, row, parked) }
}

/** The status that a card without a block shows, as the full-size card and
 *  the agent view read it from the workflow's view and row: a Cancel, the
 *  run's end, or an interrupt that holds it. A run that a successor owes its
 *  continuation is active (`presentedWorkflowState`). */
export function workflowViewCardStatus(state: LoadedWorkflowView["state"], row: Pick<WorkflowStateRow, "stoppedBy" | "continuationOwed"> | null | undefined, parked: boolean): CardStatus {
  if (row?.stoppedBy !== undefined) return row.stoppedBy === "person" ? "stopped" : "cancelled"
  switch (presentedWorkflowState(state, row)) {
    case "completed": return "completed"
    case "failed": return "error"
    case "paused": return "paused"
    default: return parked ? "paused" : "active"
  }
}

/** What the notice line says about saved progress that cannot run, which
 *  the card's Restart runs again. */
const WORKFLOW_RESTART_NOTICE = "This workflow's saved progress cannot run. Restart runs it again from its recorded request."

/** The one notice line at the top of a card's box: a changed definition,
 *  saved progress that cannot run, or an interrupt that holds agents while
 *  others run (PI-INTERACTION-240), from the workflow's held row, or a
 *  failure of the run that belongs to no phase. A run that is interrupted as
 *  a whole says so in its state, so it needs no notice of the hold. The
 *  terminal's inline card cuts the line at the 96 columns of its box. */
export function workflowCardNotice(row: { readonly definitionDrift?: WorkflowDefinitionDrift | undefined; readonly startsHeld?: true | undefined; readonly admittedActions?: readonly string[] | undefined } | undefined, block: { readonly status: CardStatus; readonly failure?: { readonly message: string } }, card: WorkflowCard | undefined): string | undefined {
  if (row?.definitionDrift !== undefined) return workflowDriftExplanation(row.definitionDrift)
  if (row?.admittedActions?.includes("workflow.restart") === true) return WORKFLOW_RESTART_NOTICE
  if (row?.startsHeld === true && isAgentInFlight(block.status)) return `An interrupt holds the agents still to start. Resume starts them${card !== undefined && card.failed > 0 ? " and runs failed agents again" : ""}.`
  return block.status === "error" && card !== undefined && !card.phases.some(({ state }) => state === "failed") ? block.failure?.message : undefined
}

/** What a card that has no plan shows in its place: the notice of a changed
 *  definition or of saved progress that cannot run, which says what the
 *  person can do, or, once the run settled, that its plan is unavailable.
 *  A launch that failed before it ran states its failure instead. */
export function workflowPlanAbsence(row: Parameters<typeof workflowCardNotice>[0], block: { readonly status: CardStatus; readonly failure?: { readonly message: string }; readonly card?: WorkflowCard | undefined }): { readonly text: string; readonly notice: boolean } | undefined {
  if (block.card !== undefined || block.status === "error") return undefined
  const notice = workflowCardNotice(row, block, undefined)
  if (notice !== undefined) return { text: notice, notice: true }
  return workflowCardSettled(block.status) ? { text: "This workflow's plan is unavailable.", notice: false } : undefined
}

/** The agents that a phase can show, in the order it shows them, and
 *  whether they are all of its agents, which a counted line then counts.
 *  A phase shows its agents while one runs or an interrupt holds it, and a
 *  person's choice wins; otherwise it shows its failed agents only. */
interface PhaseCandidates {
  readonly agents: readonly WorkflowPhaseAgent[]
  readonly whole: boolean
}

function candidates(phase: WorkflowPhase, settled: boolean, choice: "expanded" | "folded" | undefined, size: WorkflowCardSize): PhaseCandidates {
  if (phase.form === "single" || choice === "folded") return { agents: [], whole: false }
  const active = phaseExpanded(phase.state, settled, undefined)
  if (active) return { agents: size === "full" ? phase.agents : attentionOrder(phase.agents), whole: true }
  if (choice === "expanded") return { agents: phase.agents, whole: true }
  return { agents: phase.agents.filter(({ state }) => state === "failed"), whole: false }
}

/** How many agent lines a phase asks for, and whether the caps hold it. */
interface AgentLineDemand {
  readonly count: number
  readonly capped: boolean
}

/** How many agent lines each phase shows: at most {@link CARD_AGENT_LINES}
 *  each and {@link CARD_AGENT_TOTAL} in all. While the sum is higher, the
 *  phase with the most lines gives one up, the later phase on a tie, and no
 *  shrink leaves a phase fewer than {@link CARD_AGENT_MIN}. A phase whose
 *  counted line a person selected shows every agent, outside the caps. */
function agentLineCounts(wanted: readonly AgentLineDemand[]): readonly number[] {
  const lines = wanted.map(({ count, capped }) => ({ capped, shown: capped ? Math.min(count, CARD_AGENT_LINES) : count }))
  const total = () => lines.reduce((sum, line) => sum + (line.capped ? line.shown : 0), 0)
  while (total() > CARD_AGENT_TOTAL) {
    let widest: { shown: number } | undefined
    for (const line of lines) if (line.capped && line.shown > CARD_AGENT_MIN && (widest === undefined || line.shown >= widest.shown)) widest = line
    if (widest === undefined) break
    widest.shown -= 1
  }
  return lines.map(({ shown }) => shown)
}

/** What the hidden agents of a phase are, by state, which its counted line
 *  reads. */
function hiddenCounts(agents: readonly WorkflowPhaseAgent[]): NonNullable<CardPhase["agentsMore"]> {
  const count = (test: (state: WorkflowAgentState) => boolean) => agents.filter(({ state }) => test(state)).length
  return {
    count: agents.length,
    done: count((state) => state === "done"),
    running: count((state) => state === "running"),
    parked: count((state) => state === "parked"),
    failed: count((state) => state === "failed"),
    waiting: count(notStarted),
    skipped: count((state) => state === "skipped"),
  }
}

function phaseUnits(phase: WorkflowPhase): CardPhase["units"] {
  if (phase.form === "single" || !phase.expanded) return undefined
  const count = (state: WorkflowAgentState) => phase.agents.filter((agent) => agent.state === state).length
  return { done: count("done"), failed: count("failed"), running: count("running"), parked: count("parked") }
}

/** The lines `[start, end)` of `count` phases take, with one fold line for
 *  the phases before and one for the phases after. */
function foldLines(start: number, end: number, count: number): number {
  return (start > 0 ? 1 : 0) + (end - start) + (end < count ? 1 : 0)
}

/** The phases a card shows: every running, parked, or failed phase, or
 *  once the run settled every failed phase and the last one; then the most
 *  recent finished phase before them, then the phases after them, then
 *  earlier ones, while the lines fit. */
function shownRange(phases: readonly WorkflowPhase[], settled: boolean): readonly [number, number] {
  const count = phases.length
  if (count <= CARD_PHASE_LINES) return [0, count]
  const kept = phases.flatMap((phase, index) => {
    const failed = phase.state === "failed" || phase.failed > 0
    return failed || (settled ? index === count - 1 : phase.state === "running" || phase.state === "parked") ? [index] : []
  })
  const anchor = phases.findIndex(({ state }) => !settledState(state))
  let start = kept[0] ?? (anchor === -1 ? count - 1 : anchor)
  let end = (kept.at(-1) ?? start) + 1
  while (foldLines(start, end, count) > CARD_PHASE_LINES && start < end - 1) start += 1
  if (start > 0 && foldLines(start - 1, end, count) <= CARD_PHASE_LINES) start -= 1
  while (end < count && foldLines(start, end + 1, count) <= CARD_PHASE_LINES) end += 1
  while (start > 0 && foldLines(start - 1, end, count) <= CARD_PHASE_LINES) start -= 1
  return [start, end]
}

/** The two sizes of a card: inline in the parent chat, bounded by the
 *  line caps, or full-size, with every phase and every agent of an expanded
 *  phase in item order. */
export type WorkflowCardSize = "inline" | "full"

/** The card that the card's summary reader ships on the inline card's
 *  block, and that a client folds from the workflow view once a person made
 *  a choice or opened the full-size card. Its fold depends on line counts
 *  only, never on width. Each phase carries its agents' states as units for
 *  its chits, what it did once it settled, and the agents it shows. A Cancel
 *  or an interrupt reaches the outline as its cut, which parks the agents
 *  it cut. */
export function workflowCard(outline: WorkflowOutline, options: { readonly settled: boolean; readonly choices?: WorkflowCardChoices; readonly size?: WorkflowCardSize }): WorkflowCard {
  const { settled } = options
  const size = options.size ?? "inline"
  const choices = options.choices ?? NO_CHOICES
  const cut = outline.cut ?? "stopped"
  const counts = workflowUnitCounts(outline)
  const [start, end] = size === "full" ? [0, outline.phases.length] : shownRange(outline.phases, settled)
  const shown = outline.phases.slice(start, end)
  const wanted = shown.map((phase) => ({ phase, ...candidates(phase, settled, choices.phases.get(phase.key), size) }))
  const lineCounts = size === "full" ? wanted.map(({ agents }) => agents.length) : agentLineCounts(wanted.map(({ phase, agents, whole }) => ({ count: agents.length, capped: !(whole && choices.all.has(phase.key)) })))
  const coverage = outline.phases.flatMap(({ coverage: part }) => part ?? [])
  return {
    ...(size === "full" ? { size } : {}),
    done: outline.progress.done,
    total: outline.progress.total,
    failed: outline.progress.failed,
    finishedFailed: outline.progress.done - counts.done,
    running: counts.running,
    parked: counts.parked,
    ...(coverage.length === 0 ? {} : { coverage }),
    before: start,
    after: outline.phases.length - end,
    phases: wanted.map(({ phase, agents, whole }, index): CardPhase => {
      // A counted line that would stand for one agent shows that agent.
      const lines = agents.length - (lineCounts[index] ?? 0) === 1 ? agents.length : lineCounts[index] ?? 0
      const hidden = whole ? agents.slice(lines) : []
      const own = phase.form === "single" ? phase.agents : agents.slice(0, lines)
      const units = phaseUnits(phase)
      const result = settled || settledState(phase.state) ? phaseDetail(phase, cut) : undefined
      const detail: CardPhase["detail"] = phase.stop === undefined ? result : { text: [result?.text, phase.stop].filter(Boolean).join(" · "), tone: result?.tone ?? "muted" }
      const names = own.length === 0 && detail === undefined && !settled && !settledState(phase.state)
      const agentNames = names ? phase.agents.map(({ label }) => label) : undefined
      return {
        key: phase.key,
        phaseId: phase.phaseId,
        ...(phase.section === undefined ? {} : { section: phase.section }),
        ...(phase.round === undefined ? {} : { round: phase.round }),
        name: phase.name,
        form: phase.form,
        state: phase.state,
        done: phase.done,
        total: phase.total,
        failed: phase.failed,
        ...(units === undefined ? {} : { agentCount: phase.agents.length, units }),
        ...activeTime(phase),
        ...(detail === undefined ? {} : { detail }),
        ...(agentNames === undefined || agentNames.length === 0 ? {} : { agentNames }),
        ...(own.length === 0 ? {} : { agents: own.map(cardAgent) }),
        ...(hidden.length === 0 ? {} : { agentsMore: hiddenCounts(hidden) }),
      }
    }),
  }
}

/** Whether an interrupt or a Cancel holds a card's run, so its running agents
 *  read as parked. */
function cardCut(status: CardStatus): boolean {
  return status === "paused" || status === "interrupted" || status === "stopped" || status === "cancelled"
}

/** An agent's or a phase's state as its card shows it. The card's live
 *  status wins over a fold that its summary reader built from older
 *  evidence: after a Cancel, work that did not finish never runs, so it reads
 *  skipped; an agent of a card that an interrupt holds reads parked; and a
 *  parked agent of a card whose resumed run goes on reads running, unless
 *  its own interrupt (`interrupted`, from its live value) still holds it. */
function workflowCardDisplayState(state: WorkflowAgentState, status: CardStatus, interrupted = false): WorkflowAgentState {
  if ((status === "stopped" || status === "cancelled") && !settledState(state)) return "skipped"
  if (state === "running" && (cardCut(status) || interrupted)) return "parked"
  if (state === "parked" && isAgentInFlight(status) && !interrupted) return "running"
  return state
}

/** One part of the bar's label, with the short form a narrow card shows. */
export interface WorkflowCardBarPart extends SummaryPart {
  readonly short: string
}

interface WorkflowCardBar {
  readonly counts: WorkflowUnitCounts
  readonly label: readonly WorkflowCardBarPart[]
}

/** The phase's chits and what it does, in the words of its line. */
type PhaseLine = Extract<WorkflowCardLine, { readonly kind: "phase" }>

export type WorkflowCardLine =
  | { readonly kind: "notice"; readonly text: string }
  | { readonly kind: "fold"; readonly text: string; readonly tone: SummaryPart["tone"] }
  | (WorkflowSection & {
    readonly kind: "phase"
    readonly key: string
    readonly state: WorkflowAgentState
    /** The phase id with its round, such as `hunt · round 2`. */
    readonly title: string
    /** The authored name, which a client shows when a person points at it. */
    readonly name: string
    /** The chits of a phase of several agents, also after settlement. */
    readonly chits?: WorkflowUnitCounts
    /** `3/14`, or `0 targets` for a list with no items. */
    readonly count?: string
    readonly detail?: SummaryPart
    readonly failure?: string
    /** The agents of a phase of named agents that has not started, which
     *  its line names in place of a detail. */
    readonly agentNames?: readonly string[]
    /** The newest call of the running agent of a phase of one agent, absent while it responds or its environment waits. */
    readonly activity?: ToolPresentation
    /** {@link EnvironmentMark} of the running agent of a phase of one agent. */
    readonly environment?: string
    /** The phase's active time, which {@link workflowCardTime} reads. */
    readonly activeMs?: number
    readonly activeStartedAt?: number
    /** A person's choice, which marks the line. */
    readonly choice?: "expanded" | "folded"
    /** Whether a selection expands or folds the phase's agents. */
    readonly toggles: boolean
    /** The agent of a phase of one agent, which a selection of the phase
     *  opens once it started. */
    readonly agentNodeId?: string
    readonly opens: boolean
    /** Whether a selection of the phase opens the model settings of the
     *  agent of a phase of one agent, which has not started. */
    readonly configures: boolean
    readonly model?: string
    readonly expanded: boolean
  })
  | {
    readonly kind: "agent"
    readonly section?: string
    readonly phaseKey: string
    readonly agentNodeId: string
    readonly label: string
    readonly state: WorkflowAgentState
    readonly detail?: WorkflowAgentDetail
    readonly environment?: string
    /** The agent's active time, which {@link workflowCardTime} reads. */
    readonly activeMs?: number
    readonly activeStartedAt?: number
    /** The last line under its phase, which the tree draws with `└`. */
    readonly last: boolean
    readonly opens: boolean
    /** Whether a selection opens the model settings at the agent's record,
     *  because the agent has not started. */
    readonly configures: boolean
    readonly seat?: WorkflowAgentSeat
    readonly model?: string
  }
  | { readonly kind: "counted"; readonly section?: string; readonly phaseKey: string; readonly text: string; readonly short: string; /** Whether a selection lists every agent. */ readonly expands: boolean }
  | ({ readonly kind: "bar" } & WorkflowCardBar)

/** The states of a counted line in the order it names them, each with its
 *  word. */
const COUNTED_WORDS = [["done", "done"], ["running", "running"], ["parked", "interrupted"], ["failed", "failed"], ["waiting", "to start"], ["skipped", "skipped"]] as const

/** The counted line of a phase, such as `+24 more · 18 done · 2 running ·
 *  4 to start`, with each hidden agent in the state its line would show. */
function countedText(more: NonNullable<CardPhase["agentsMore"]>, status: CardStatus) {
  const shown = new Map<WorkflowAgentState, number>()
  for (const [state] of COUNTED_WORDS) {
    const display = workflowCardDisplayState(state, status)
    const bucket = display === "queued" || display === "conditional" ? "waiting" : display
    shown.set(bucket, (shown.get(bucket) ?? 0) + more[state])
  }
  const parts = COUNTED_WORDS.flatMap(([state, word]) => {
    const count = shown.get(state) ?? 0
    return count > 0 ? [`${count} ${word}`] : []
  })
  return {
    text: [`+${more.count} more`, ...parts].join(" · "),
    short: `${more.count} more: ${parts.join(", ")}`,
  }
}

/** Stored cards and live cards keep the original handoff. Only the compact line needs plain text. */
function phasePreview(phase: CardPhase) {
  if (phase.state !== "done" || phase.form !== "single" || !phase.detail) return phase.detail
  return { ...phase.detail, text: markdownPreview(phase.detail.text) }
}

function phaseLine(phase: CardPhase, input: { readonly previousSection: string | undefined; readonly status: CardStatus; readonly live: ReadonlyMap<string, WorkflowAgentLive>; readonly choice: "expanded" | "folded" | undefined; readonly copy: WorkflowCardCopy | undefined; readonly model: string | undefined; readonly environment: string | undefined }): PhaseLine {
  const state = workflowCardDisplayState(phase.state, input.status)
  // A cut holds every agent that ran when it came.
  const units = phase.units === undefined || !cardCut(input.status) ? phase.units : { ...phase.units, running: 0, parked: phase.units.running + phase.units.parked }
  const chits = units === undefined || !phase.agentCount ? undefined : { ...units, total: phase.agentCount }
  const count = phase.agentCount === undefined || units === undefined ? undefined : phase.agentCount === 0 ? "0 targets" : `${units.done}/${phase.agentCount}`
  const agent = phase.form === "single" ? phase.agents?.[0] : undefined
  const toggles = input.copy === undefined && phase.form !== "single" && (phase.agentCount ?? 0) > 0
  const own = agent?.attemptId === undefined || state !== "running" ? undefined : input.live.get(agent.attemptId)
  const running = phase.form === "single" && state === "running" ? runningDetail(own ?? {}) : undefined
  const activity = running?.kind === "activity" ? own?.activity : undefined
  const expanded = toggles && phaseExpanded(phase.state, workflowCardSettled(input.status), input.choice)
  const agentNames = phase.agents?.length || settledState(phase.state) ? undefined : phase.agentNames
  const detail = agentNames !== undefined ? undefined : phasePreview(phase)
    ?? (running?.kind === "state" ? { text: running.text, tone: "muted" as const } : undefined)
    ?? (phase.form === "single" && state === "parked" ? { text: workflowCardCut(input.status) ?? "interrupted", tone: "muted" as const } : undefined)
    ?? (state === "conditional" ? { text: CONDITIONAL_PHASE_LABEL, tone: "muted" as const } : undefined)
  // Stored card details are one string. Split only the generated join suffix,
  // never a person's handoff or a coverage warning.
  const failure = phase.form === "list" && phase.failed > 0 ? `, ${phase.failed} failed` : ""
  const split = failure && detail?.text.endsWith(failure)
  return {
    kind: "phase",
    ...workflowSection(phase.section, input.previousSection),
    key: phase.key,
    state,
    title: workflowPhaseTitle(phase),
    name: phase.name,
    ...(chits === undefined ? {} : { chits }),
    ...(count === undefined ? {} : { count }),
    ...(detail === undefined || detail.text === "" ? {} : split ? { detail: { text: detail.text.slice(0, -failure.length), tone: "muted" as const }, failure } : { detail }),
    ...(agentNames === undefined ? {} : { agentNames }),
    ...(activity === undefined ? {} : { activity }),
    ...environmentMark({ environmentLabel: input.environment }),
    ...(input.model === undefined ? {} : { model: input.model }),
    expanded,
    ...activeTime(phase),
    ...(input.choice === undefined ? {} : { choice: input.choice }),
    toggles,
    ...(agent === undefined ? {} : { agentNodeId: agent.agentNodeId }),
    opens: input.copy?.linked !== false && agent !== undefined && workflowAgentOpens(agent),
    configures: input.copy === undefined && !toggles && agent !== undefined && workflowAgentConfigures(agent, input.status),
  }
}

/** Keep the ratio for partial or compressed progress, not beside the same result count. */
export function workflowPhaseCount(line: PhaseLine, slots: number): string {
  const total = line.chits?.total
  if (total && total <= slots && line.chits?.done === total && line.detail?.text === workflowResultCount(total)) return ""
  return line.count ?? ""
}

/** A forked chat's copy of a card. It states the fork (ARCH-SESSIONS-057), so
 *  its lines expand and configure nothing, and they open an agent only while
 *  the run still exists (`linked`). */
export interface WorkflowCardCopy {
  readonly linked: boolean
}

/** The lines both clients draw inside the card's box: one notice, the fold
 *  of earlier phases, one
 *  line for each phase with the agents it shows as a tree under it and its
 *  counted line, the fold of later phases, and the plan bar. `live` is the workflow's `workflow_live` value, which names
 *  each running agent's newest call. The outline includes agents outside the inline limit, so a shared label describes the whole phase. */
export function workflowCardLines(card: WorkflowCard, input: {
  readonly status: CardStatus
  readonly live: readonly WorkflowAgentLive[]
  readonly notice?: string | undefined
  readonly choices?: WorkflowCardChoices
  readonly outline?: WorkflowOutline | undefined
  /** The model of an agent that has started, or that `configures` because it still can. */
  readonly modelLabel?: ((agentNodeId: string, configures: boolean) => string | undefined) | undefined
  readonly copy?: WorkflowCardCopy | undefined
}): readonly WorkflowCardLine[] {
  const { copy } = input
  const cut = workflowCardCut(input.status)
  const live = new Map(input.live.map((entry) => [entry.attemptId, entry]))
  const phases = new Map(input.outline?.phases.map((phase) => [phase.key, phase]))
  const lines: WorkflowCardLine[] = []
  if (input.notice !== undefined && input.notice !== "") lines.push({ kind: "notice", text: input.notice })
  if (card.before > 0) lines.push({ kind: "fold", text: `✓ ${card.before} done`, tone: "done" })
  for (const [position, phase] of card.phases.entries()) {
    const agents = phase.agents ?? []
    const outlined = phases.get(phase.key)
    const members = outlined?.agents ?? agents
    const complete = members.length === (phase.agentCount ?? 1)
    const models = new Map<string, string | undefined>()
    const locations = new Set<string | undefined>()
    for (const member of members) {
      const own = member.attemptId === undefined ? undefined : live.get(member.attemptId)
      if (workflowCardDisplayState(member.state, input.status, own?.interruptedAt !== undefined) === "running") locations.add(own?.environmentLabel)
      const configures = copy === undefined && workflowAgentConfigures(member, input.status)
      // An agent that never started and no longer can has no model, whatever its line showed while it waited.
      if (input.modelLabel) models.set(member.agentNodeId, configures || workflowAgentOpens(member) ? input.modelLabel(member.agentNodeId, configures) : undefined)
    }
    // A capped card alone cannot tell us what the hidden agents run.
    const model = complete && new Set(models.values()).size === 1 ? models.values().next().value : undefined
    const environment = complete && locations.size === 1 ? locations.values().next().value : undefined
    lines.push(phaseLine(phase, { previousSection: card.phases[position - 1]?.section, status: input.status, live, choice: input.choices?.phases.get(phase.key), copy, model, environment }))
    if (phase.form === "single") continue
    const section = phase.section === undefined ? {} : { section: phase.section }
    const seats = new Map(outlined?.agents.map(agent => [agent.agentNodeId, agent.seat]))
    for (const [index, agent] of agents.entries()) {
      const own = agent.attemptId === undefined ? undefined : live.get(agent.attemptId)
      const state = workflowCardDisplayState(agent.state, input.status, own?.interruptedAt !== undefined)
      const detail = workflowAgentDetail({ state, runtimeActivity: own?.runtimeActivity, environmentWait: own?.environmentWait, ...(agent.detail === undefined ? {} : { detail: agent.detail }), ...(own?.activity === undefined ? {} : { activity: own.activity }) }, cut)
      const seat = seats.get(agent.agentNodeId)
      const ownModel = model === undefined ? models.get(agent.agentNodeId) : undefined
      lines.push({
        kind: "agent",
        ...section,
        phaseKey: phase.key,
        agentNodeId: agent.agentNodeId,
        label: agent.label,
        state,
        ...(environment === undefined && state === "running" ? environmentMark(own ?? {}) : {}),
        ...(detail === undefined ? {} : { detail }),
        ...activeTime(agent),
        last: index === agents.length - 1 && phase.agentsMore === undefined,
        opens: copy?.linked !== false && workflowAgentOpens(agent),
        configures: copy === undefined && workflowAgentConfigures(agent, input.status),
        ...(seat === undefined ? {} : { seat }),
        ...(ownModel === undefined ? {} : { model: ownModel }),
      })
    }
    if (phase.agentsMore !== undefined) lines.push({ kind: "counted", ...section, phaseKey: phase.key, ...countedText(phase.agentsMore, input.status), expands: copy === undefined })
  }
  if (card.after > 0) lines.push({ kind: "fold", text: `○ ${card.after} more`, tone: "muted" })
  lines.push({ kind: "bar", ...workflowCardBar(card, input.status) })
  return lines
}

/** The active time of a phase or agent at `now`: a running one's time runs,
 *  a settled one shows the time it worked, and a parked one shows its time
 *  once that time stopped, as it does while the whole run is interrupted.
 *  One that has not started shows nothing. */
export function workflowCardTime(item: WorkflowActiveTime & { readonly state: WorkflowAgentState }, now: number): string {
  if (item.activeMs === undefined || notStarted(item.state)) return ""
  if (item.state === "parked" && item.activeStartedAt !== undefined) return ""
  return workflowAgentFigures(item, now)
}

/** The bar's counts and its label, such as `7/21 done · 11 running`,
 *  `7/21 done · 11 interrupted`, or `17/21 done · 1 failed`, then the
 *  coverage of each list. A narrow card reads `7/21 · 11 running`. A
 *  settled card's bar shows only finished work. A cut holds every unit
 *  that ran; in a run that goes on, the units that their own interrupt
 *  holds count as interrupted, as the phase line and the agent view's band
 *  count them. */
function workflowCardBar(card: WorkflowCard, status: CardStatus): WorkflowCardBar {
  const settled = workflowCardSettled(status)
  const cut = cardCut(status)
  const running = settled || cut ? 0 : card.running
  const parked = settled ? 0 : cut ? card.running + card.parked : card.parked
  const counts = { done: Math.max(0, card.done - card.finishedFailed), failed: card.failed, running, parked, total: card.total }
  return {
    counts,
    label: [...workflowProgressLabel(counts), ...(card.coverage ?? []).map((part) => ({ ...part, short: part.text }))],
  }
}

/** The words of a workflow's progress, such as `7/21 done · 11 running`,
 *  `7/21 done · 11 interrupted`, or `17/21 done · 1 failed`, each part with
 *  the short form that a narrow card shows. The short form drops only the
 *  word `done`, such as `7/21 · 11 running`, so a narrow count never mixes
 *  short and full words. The plan bar and the agent view's workflow band
 *  read the same words. */
export function workflowProgressLabel(counts: WorkflowUnitCounts): readonly WorkflowCardBarPart[] {
  const { done, total, running, parked, failed } = counts
  const label: WorkflowCardBarPart[] = [{ text: `${done}/${total} done`, short: `${done}/${total}`, tone: total > 0 && done === total ? "done" : "plain" }]
  if (running > 0) label.push({ text: `${running} running`, short: `${running} running`, tone: "plain" })
  if (parked > 0) label.push({ text: `${parked} interrupted`, short: `${parked} interrupted`, tone: "plain" })
  if (failed > 0) label.push({ text: `${failed} failed`, short: `${failed} failed`, tone: "failed" })
  return label
}

/** The name of a workflow run on its full-size card and its agent view in
 *  every client: the run's name that its view carries, which is the title
 *  that its launch gave it or its workflow's name, as the inline card's
 *  label is; else, while the view has not loaded, the session's title. */
export function workflowRunName(view: { readonly name?: string | undefined } | undefined, sessionTitle: string | undefined): string {
  return view?.name || sessionTitle || "Workflow"
}

export interface WorkflowCardHeaderPart {
  readonly text: string
  readonly tone: SummaryPart["tone"] | "warning"
}

/** The header's parts after the workflow's name: its state word when it is
 *  not running and its time. A narrow header never drops either. A workflow card names no
 *  operation count, because the box shows the plan. */
export function workflowCardHeaderParts(block: Parameters<typeof runStatusLabel>[0] & Pick<AgentGroupBlock, "duration" | "activeStartedAt">, now: number): readonly WorkflowCardHeaderPart[] {
  const parts: WorkflowCardHeaderPart[] = []
  const word = block.status === "completed" ? "Completed" : block.status === "error" ? "Failed" : runStatusLabel(block)
  if (word !== undefined) parts.push({ text: word, tone: block.status === "error" ? "failed" : block.status === "completed" ? "muted" : "warning" })
  const time = workflowAgentFigures({ activeMs: block.duration ?? 0, ...(isAgentInFlight(block.status) && block.activeStartedAt !== undefined ? { activeStartedAt: block.activeStartedAt } : {}) }, now)
  if (time) parts.push({ text: time, tone: "muted" })
  return parts
}
