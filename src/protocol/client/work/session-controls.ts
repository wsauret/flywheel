/**
 * The one composition of a session's interrupt, resume, and stop controls and
 * of the copy that names an interrupted, resumed, or stopped run, so the
 * terminal and the web client admit the same controls from the same row and
 * describe the same state in the same words (PI-AGENT-020, PI-AGENT-072,
 * PI-INTERACTION-043, PI-INTERACTION-101, PI-INTERACTION-103, PI-INTERACTION-044, PI-INTERACTION-115, PI-INTERACTION-140).
 */

import { isActiveActivity, type FrontendMutation, type RuntimeClient, type ChatSessionAction, type SessionCatalogRow, type SessionRow, type StoppedBy, type SubagentSessionAction, type WorkflowDefinitionDrift, type WorkflowSessionAction } from "../../runtime/app-service-types.js"
import type { AgentEnvironmentReading, StatusView } from "../../session/status-protocol-types.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../session/workflow-view-protocol-types.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AgentGroupBlock, PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import { lostToCleanClose } from "../runtime/connection-failures.js"
import { CANCELED_LABEL, interruptedLabel, PARENT_CANCELED_LABEL, PARTIAL_LABEL, SUBAGENT_INTERRUPTED_LABEL } from "../../../infra/substrate/output/run-labels.js"
interface WorkControlOwner {
  readonly workflowId: string
  /** An interrupt holds the agents that have not started. */
  readonly startsHeld?: true
  readonly admittedActions: readonly ("workflow.send" | "workflow.interrupt" | "workflow.resume" | "workflow.restart" | "workflow.stop" | "workflow.delete")[]
}

/** Any row's admitted actions; a control reads the ones its kind admits. */
type SessionAction = ChatSessionAction | WorkflowSessionAction | SubagentSessionAction | WorkControlOwner["admittedActions"][number]

/** The controls a row admits. A message reaches every chat, and a child
 *  while it has not ended; Interrupt is the one resumable cut of every
 *  agent-shaped session; Resume continues it; Cancel ends a child for good:
 *  a canceled child admits no Resume, Interrupt, or message. A client never
 *  decides finality itself: it reads what the runtime admits.
 *  A row listed without turn-end evidence
 *  admits no Resume; the detail read always carries it. */
export interface SessionControls {
  readonly message: boolean
  readonly interrupt: boolean
  readonly resume: boolean
  /** A workflow whose saved progress cannot run starts again from its
   *  recorded request. */
  readonly restart: boolean
  readonly stop: boolean
}

export type ControlRow = Pick<SessionRow, "kind" | "admittedActions"> | WorkControlOwner

export function sessionControls(row: ControlRow | undefined): SessionControls {
  const actions: readonly SessionAction[] = row?.admittedActions ?? []
  if (row === undefined) return { message: false, interrupt: false, resume: false, restart: false, stop: false }
  return {
    message: "workflowId" in row ? row.admittedActions.includes("workflow.send") : row.kind === "chat" || actions.includes("session.send"),
    interrupt: actions.includes("workflowId" in row ? "workflow.interrupt" : interruptMutationType(row.kind)),
    resume: actions.includes("workflowId" in row ? "workflow.resume" : resumeMutationType(row.kind)),
    restart: actions.includes("workflow.restart"),
    stop: actions.includes("background.terminate") || ("workflowId" in row && row.admittedActions.includes("workflow.stop")),
  }
}

/** The controls a session offers now. Interrupt and Resume are one slot:
 *  Interrupt while a turn or an agent runs and the row admits it, Resume while
 *  nothing runs and the row admits it; never both, and neither when the
 *  row cannot say (a listing without evidence). Cancel ends the current execution and is
 *  separate. */
export interface OfferedSessionControls {
  readonly primary: "interrupt" | "resume" | null
  readonly stop: boolean
}

/** The row admits from durable evidence, which still names the interrupt
 *  until the resumed turn's reply commits, so the row can admit Interrupt
 *  and Resume together; the live status says which one applies now
 *  (`isInterruptible`), and an Interrupt is offered only while there is
 *  something to interrupt. */
export function offeredSessionControls(row: Pick<SessionRow, "kind" | "admittedActions" | "parentSessionId" | "parentToolUseId"> | null | undefined, interruptible: boolean): OfferedSessionControls {
  const admitted = sessionControls(row ?? undefined)
  const primary = interruptible ? admitted.interrupt ? "interrupt" : null : admitted.resume ? "resume" : null
  return { primary, stop: stopMutation(row ?? undefined) !== undefined }
}

/** A subagent header takes Interrupt or Resume from its child's admitted
 *  row. Cancel ends the parent's call: offered while the child runs, and
 *  after that while its row admits it, as for an interrupted, partial, or
 *  failed child. A card holds no row once its child is final, and none for a
 *  forked chat's copy, because a parent controls only its own children
 *  (ARCH-SESSIONS-015). */
export function subagentCardControls(row: Parameters<typeof offeredSessionControls>[0], inFlight: boolean): OfferedSessionControls {
  const offered = offeredSessionControls(row, inFlight)
  return { primary: offered.primary, stop: inFlight || offered.stop }
}

const CONTINUED_BY_PARENT = "To continue its work, message the session that started it."

/** What a subagent's own view says under its transcript once its run ended:
 *  a completed child reads finished, a partial one reads Partial and keeps
 *  its Resume, and a canceled one says who canceled it and that it is final.
 *  Nothing for any other child. */
export function subagentOutcomeNotice(row: Pick<SessionRow, "kind"> & { readonly runOutcome?: string } | null | undefined): string | undefined {
  if (row?.kind !== "subagent") return undefined
  switch (row.runOutcome) {
    case "completed": return `This subagent finished. ${CONTINUED_BY_PARENT} Messages that it did not read are kept there.`
    case "partial": return `${PARTIAL_LABEL}: this subagent stopped before its work was done. Resume continues it.`
    case "stopped": return `${CANCELED_LABEL}: this subagent is final and cannot resume. ${CONTINUED_BY_PARENT}`
    case "cancelled": return `${PARENT_CANCELED_LABEL}: this subagent is final and cannot resume. ${CONTINUED_BY_PARENT}`
    default: return undefined
  }
}

/** A listed chat as its detail read leaves it. The catalog listing carries
 *  no turn-end evidence, and the detail read does: the actions the evidence
 *  admits, such as Resume after an interrupt. Every client lays that
 *  evidence over the listed row, which stays the authority for everything
 *  else. A detail of another kind, or none, lays nothing. */
export function withDetailEvidence(listed: SessionCatalogRow, detail: SessionRow | null | undefined): SessionCatalogRow {
  if (detail === null || detail === undefined || detail.kind !== "chat" || detail.admittedActions === undefined) return listed
  return { ...listed, admittedActions: detail.admittedActions }
}

type InterruptStatus = Pick<StatusView, "activity" | "waitingOnBackgroundWork">

/** Whether a session has something an Interrupt cuts now: a running turn or
 *  agent, or a park that waits on background work. A park that waits on
 *  background work is still the agent's turn, so the person can take it
 *  back before the work settles and starts the agent again. Every
 *  Interrupt control, the Escape key, and the hint that names it read this
 *  one rule. */
export function isInterruptible(status: InterruptStatus | undefined): boolean {
  return isActiveActivity(status?.activity) || status?.waitingOnBackgroundWork === true
}

/** The interrupt mutation a row's kind answers to; one control, three sessions. */
function interruptMutationType(kind: SessionRow["kind"]): "chat.interrupt" | "subagent.interrupt" {
  return kind === "subagent" ? "subagent.interrupt" : "chat.interrupt"
}

/** What a person hears when a control is not taken: the runtime's refusal in
 *  its own words, a warning when nothing was running, or the failure that
 *  kept the dispatch from being answered. */
export interface ControlRefusal {
  readonly reason: string
  readonly variant: "warning" | "error"
}

/** Dispatches the Interrupt a row's kind answers to, for every control that
 *  offers one, and never rejects. It answers nothing when the runtime took
 *  the interrupt, and nothing when the runtime's clean close lost the dispatch
 *  with its connection, as a planned replacement's stop does: that is a
 *  routine stop, not a fault to show (PI-REMOTE-012). Otherwise it answers the
 *  refusal or the failure. A workflow answers whether an agent was running and
 *  why the runtime could not interrupt it; a chat or a child answers with a
 *  mutation result. */
export async function dispatchInterrupt(client: Pick<RuntimeClient, "dispatch">, row: Pick<SessionRow, "id" | "kind"> | Pick<WorkControlOwner, "workflowId">, targets?: readonly string[]): Promise<ControlRefusal | undefined> {
  try {
    if ("workflowId" in row) {
      const result = await client.dispatch({ type: "workflow.interrupt", workflowId: row.workflowId, ...(targets === undefined ? {} : { targets }) })
      if (result.kind !== "interrupt") return { reason: `unexpected ${result.kind}`, variant: "error" }
      if (result.interrupted) return undefined
      return result.reason === undefined ? { reason: "nothing is running", variant: "warning" } : { reason: result.reason, variant: "error" }
    }
    const result = await client.dispatch({ type: row.kind === "subagent" ? "subagent.interrupt" : "chat.interrupt", sessionId: row.id })
    return result.ok ? undefined : { reason: result.error, variant: "error" }
  } catch (cause) {
    return lostToCleanClose(cause) ? undefined : { reason: errorMessage(cause), variant: "error" }
  }
}

export function resumeMutationType(kind: SessionRow["kind"]): "chat.resume" | "subagent.resume" {
  return kind === "subagent" ? "subagent.resume" : "chat.resume"
}

/** What a person hears when the runtime accepted a Resume that shows no
 *  other change: one that its one-minute deadline answered after its commit
 *  point, whose work is starting and reports its own end (PI-AGENT-140), and
 *  one that found no interrupted turn or waiting agent (PI-AGENT-141). Undefined for every
 *  other answer, which a surface shows as it shows any accepted or refused
 *  control. */
export function resumeNotice(result: { readonly ok: boolean; readonly starting?: true; readonly nothingToResume?: true }): string | undefined {
  if (!result.ok) return undefined
  if (result.nothingToResume === true) return "Nothing to resume."
  return result.starting === true ? "Resume was accepted. The work is starting." : undefined
}

/** Serializes Resume with workflow message targets; other session kinds remain target-free. */
export function resumeMutation(row: Pick<SessionRow, "id" | "kind"> | Pick<WorkControlOwner, "workflowId">, targets?: readonly string[]): Extract<FrontendMutation, { type: "chat.resume" | "workflow.resume" | "subagent.resume" }> {
  return "workflowId" in row
    ? { type: "workflow.resume", workflowId: row.workflowId, ...(targets === undefined ? {} : { targets }) }
    : { type: row.kind === "subagent" ? "subagent.resume" : "chat.resume", sessionId: row.id }
}

/** A park labels the workflow when nothing remains interruptible, which an agent that counts its operations live and that no interrupt holds is, and something holds it: an agent that an interrupt holds in the workflow's `workflow_live` value, or the session row's Resume or Restart admission. Restart is admitted only for saved progress that cannot run, which holds the run as an interrupt does. */
export function workflowParked(live: readonly WorkflowAgentLive[], row?: ControlRow | null): boolean {
  const controls = sessionControls(row ?? undefined)
  const interruptible = live.some(({ operations, interruptedAt }) => operations !== undefined && interruptedAt === undefined)
  return !interruptible && (controls.resume || controls.restart || live.some(({ interruptedAt }) => interruptedAt !== undefined))
}

/** A control of a whole workflow, which its card's header offers. */
export type WorkflowControl = "interrupt" | "resume" | "restart"

/** The controls of a workflow card's header: the workflow's own control,
 *  when the row admits one, which agents a Resume beside its Interrupt runs,
 *  and whether Cancel shows. */
export interface WorkflowCardControls {
  readonly primary?: WorkflowControl
  /** A Resume shows beside the Interrupt of the agents that run: it starts
   *  the agents that an interrupt holds, or runs the failed agents again. */
  readonly resumeBeside?: "held" | "failed"
  readonly stop: boolean
}

/** The controls of a workflow card's header, at both sizes. The detail row
 *  admits from durable evidence, so it can admit Interrupt and Resume
 *  together; the card's block says which applies now. Saved progress that
 *  cannot run offers Restart, which runs the workflow again from its
 *  recorded request. While an interrupt parks the run (`parked`), the
 *  workflow's own control is Resume; otherwise it is Interrupt, else Resume,
 *  as the row admits them. Cancel ends the parent's call, which the card's
 *  block can stop while its run goes on and the row admits while the call
 *  still waits. `view` is the workflow's view, which says whether an agent
 *  failed. */
export function workflowCardControls(row: ControlRow | undefined, inFlight: boolean, parked: boolean, view?: Pick<LoadedWorkflowView, "tree">): WorkflowCardControls {
  const admitted = sessionControls(row)
  const primary = workflowPrimaryControl(admitted, parked)
  // While other agents run, the row admits Resume for the agents that an
  // interrupt holds (PI-INTERACTION-240) and for an agent that failed
  // (PI-AGENT-072), so the card offers it beside the Interrupt. The Resume of
  // a held run also runs its failed agents again.
  const resumeBeside = primary !== "interrupt" || !admitted.resume ? undefined
    : row !== undefined && "startsHeld" in row && row.startsHeld ? "held"
      : view && workflowHoldsFailedAgent(view) ? "failed" : undefined
  return { ...(primary === undefined ? {} : { primary }), ...(resumeBeside === undefined ? {} : { resumeBeside }), stop: inFlight || admitted.stop }
}

/** Whether an agent of the workflow failed, which a Resume runs again. */
function workflowHoldsFailedAgent(view: Pick<LoadedWorkflowView, "tree">): boolean {
  return view.tree.nodes.some((node) => node.kind === "agent" && node.disposition === "failed")
}

/** A parked workflow offers Resume, never Interrupt. */
function workflowPrimaryControl(admitted: SessionControls, parked: boolean): WorkflowControl | undefined {
  if (admitted.restart) return "restart"
  if (!parked && admitted.interrupt) return "interrupt"
  return admitted.resume ? "resume" : undefined
}

/** Whether a child's status says that it is final: completed, or canceled by a
 *  person (`stopped`) or by its parent (`cancelled`). It reads no more input,
 *  and its parent session continues the work. A card's status is the runtime's
 *  settled evidence, so a final card offers no control, whatever an older held
 *  row of its child still admits. */
export function childCardFinal(status: AgentGroupBlock["status"] | Extract<SessionRow, { readonly kind: "subagent" }>["runOutcome"]): boolean {
  return status === "completed" || status === "stopped" || status === "cancelled"
}

export interface ChildCancelOptions {
  readonly kind: "workflow" | "subagent"
  readonly interruptible?: boolean
}

/** The question every client asks before it cancels a child (PI-INTERACTION-095),
 *  because a canceled child is final. `name` is the child's title as the
 *  control's surface shows it. Command Stop asks nothing. */
export function childCancelConfirmation(name: string, options?: ChildCancelOptions) {
  const noun = options?.kind === "workflow" ? "workflow" : "agent"
  return {
    title: `Cancel ${name}?`,
    detail: `Canceled work is final and cannot resume.${options?.interruptible ? " Use Interrupt to pause it." : ""}`,
    confirmLabel: `Cancel ${noun}`,
    keepLabel: `Keep ${noun}`,
  } as const
}

/** Cancel is the parent's termination of the tool call this session answers:
 *  the same `background.terminate` that stops a background command. It is
 *  absent for a row that admits no Cancel or carries no parent tool call. */
export function stopMutation(row: Pick<SessionRow, "kind" | "admittedActions" | "parentSessionId" | "parentToolUseId"> | undefined): Extract<FrontendMutation, { type: "background.terminate" }> | undefined {
  if (!sessionControls(row).stop || row?.parentSessionId === undefined || row.parentToolUseId === undefined) return undefined
  return { type: "background.terminate", sessionId: row.parentSessionId, toolUseId: row.parentToolUseId }
}

/** Who canceled a child, in the words its card uses. */
function canceledLabel(by: StoppedBy): string {
  return by === "person" ? CANCELED_LABEL : PARENT_CANCELED_LABEL
}

/** The run state a child card carries on either side of the wire: the saved
 *  `paused` state names who interrupted it. */
type RunState =
  | { readonly status: Exclude<AgentGroupBlock["status"], "paused"> }
  | { readonly status: "paused"; readonly pausedBy: PausedBy }

/** A child card's run state in the words a person reads, or nothing for a
 *  state its header does not name. The projections write the same words from
 *  infra, so a card and its transcript row never disagree. */
export function runStatusLabel(block: RunState): string | undefined {
  switch (block.status) {
    case "interrupted": return SUBAGENT_INTERRUPTED_LABEL
    case "paused": return interruptedLabel(block.pausedBy)
    case "cancelled": return PARENT_CANCELED_LABEL
    case "stopped": return CANCELED_LABEL
    case "partial": return PARTIAL_LABEL
    default: return undefined
  }
}

/** The state that a workflow's phase line names after its phases, in the
 *  words a person reads, or nothing while the workflow runs or waits to start. The
 *  state is the workflow view's, which every control commit restates from
 *  committed control. The saved `paused` state is an interrupt, unless its
 *  last Resume found a changed definition, and a Cancel ends the run for its
 *  parent whatever the saved state says. A Cancel reads "Canceled" or
 *  "Canceled by the parent" exactly as every other card names it, because
 *  the product names canceled work by who canceled it. The phase line of the web client and
 *  of the terminal both read this. */
export function workflowStateLabel(state: LoadedWorkflowView["state"], row: WorkflowStateRow | null | undefined, parked = false): string | undefined {
  if (row?.stoppedBy !== undefined) return canceledLabel(row.stoppedBy)
  const presented = presentedWorkflowState(state, row)
  if (presented === "paused") return row?.definitionDrift === undefined ? "interrupted" : "cannot continue"
  return presented === "completed" || presented === "failed" ? presented : parked ? "interrupted" : undefined
}

/** What a workflow's held detail row adds to its view's state. */
export interface WorkflowStateRow {
  readonly stoppedBy?: StoppedBy
  readonly definitionDrift?: WorkflowDefinitionDrift
  readonly continuationOwed?: true
}

/** The state a workflow presents: its committed state, except that a run a
 *  planned replacement paused runs on while the successor owes it its
 *  continuation (`continuationOwed`, ARCH-SESSIONS-039). Committed control
 *  stays the view's state; the row's owed record is the only source of the
 *  difference. */
export function presentedWorkflowState(state: LoadedWorkflowView["state"], row: Pick<WorkflowStateRow, "continuationOwed"> | null | undefined): LoadedWorkflowView["state"] {
  return state === "paused" && row?.continuationOwed === true ? "running" : state
}

/** What a workflow's Resume does, in the words its control shows: a failed
 *  run runs its failed agents again, and any other run continues from its
 *  current phase. */
export function workflowResumeTitle(state: LoadedWorkflowView["state"]): string {
  return state === "failed"
    ? "Run the failed agents again, with no new message. Every finished agent that does not read a failed agent's output keeps its result."
    : "Continue this workflow from its current phase, with no new message"
}

/** What the Resume beside a workflow's Interrupt does
 *  (`WorkflowCardControls.resumeBeside`), in the words its control shows. The
 *  agents that run now are not its subject, so it never says "continue". */
export function workflowResumeBesideTitle(beside: NonNullable<WorkflowCardControls["resumeBeside"]>): string {
  return beside === "held"
    ? "Start every agent that an interrupt holds and run any failed agent again, with no new message."
    : workflowResumeTitle("failed")
}

/** What a workflow phase says while the output of an earlier phase still
 *  decides whether it runs. The workflow card reads this. */
export const CONDITIONAL_PHASE_LABEL = "if needed"

/** What a child that waits on the session that started it shows, on its
 *  card, in its viewer, and in the background index of its chat. */
export const WAITING_ON_PARENT = "Waiting on parent"

/** What a session that waits on the reply of another session shows. */
export const WAITING_FOR_REPLY = "Waiting for message response"

/** Selects the reply wait the status shows: the parent first, then the oldest open wait. */
export function displayedReplyWait<Wait extends StatusView["replyWaits"][number]>(waits: readonly Wait[], isParent: (wait: Wait) => boolean): Wait | undefined {
  return waits.find(isParent) ?? waits[0]
}

/** What a parked session waits on, in the words its status line and its
 *  card use: "Waiting on parent" while it waits on the session that started
 *  it, and "Waiting for message response" while it waits on another session. A session
 *  that waits on its parent and on others names its parent, which is the
 *  wait a person can answer. Nothing while it runs or waits on no reply. */
export function replyWaitLabel(status: Pick<StatusView, "waitingOnBackgroundWork" | "replyWaits"> | undefined, parentSessionId: string | undefined): string | undefined {
  const wait = status?.waitingOnBackgroundWork ? displayedReplyWait(status.replyWaits, (candidate) => candidate.sessionId === parentSessionId) : undefined
  if (wait === undefined) return undefined
  if (wait.sessionId === parentSessionId) return WAITING_ON_PARENT
  return WAITING_FOR_REPLY
}

/** The child's current activity, the reply it waits on, and its environment. */
export interface ChildCardStatus extends AgentEnvironmentReading {
  readonly waitingOn: string | undefined
  readonly activity?: StatusView["activity"]
}

export function childCardStatus(status: Pick<StatusView, "activity" | "waitingOnBackgroundWork" | "replyWaits" | keyof AgentEnvironmentReading> | undefined, parentSessionId: string | undefined): ChildCardStatus {
  return {
    waitingOn: replyWaitLabel(status, parentSessionId),
    ...(status === undefined ? {} : { activity: status.activity }),
    ...(status?.environmentWait === undefined ? {} : { environmentWait: status.environmentWait }),
    ...(status?.environmentLabel === undefined ? {} : { environmentLabel: status.environmentLabel }),
  }
}
