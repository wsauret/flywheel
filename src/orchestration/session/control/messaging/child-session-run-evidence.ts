import { subagentDisplayLabel } from "../../../../infra/substrate/output/tools/detail-helpers.js"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { ChatSessionAction, ChildRunStatus, ChildSessionRow, StoppedBy, SubagentIdentity, SubagentSessionAction } from "../../../../protocol/runtime/app-service-types.js"
import { installedChildSessionHistory } from "../module-session-operations.js"
import type { ChildSessionRun } from "../../../module-contract/module-seams.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import type { Session } from "../../metadata/schemas.js"
import type { SessionLifecycleState } from "../../metadata/types.js"
import { isFinalSubagentRun } from "../child-continuation.js"
import { chatSessionActions, readChildStop, workflowInteractionRefusal } from "../chat-session-run-evidence.js"
import { readWorkflowControlStatuses } from "../../../../workflows/vm/recovery/control-status.js"
import type { ChatTurnEnd } from "../../conversation/turn-end-record.js"

/** What a child's current run admits, read from the run projection: the one
 *  source the child's row, its parent's card, the replacement blockers, and
 *  resume admission all read (ARCH-SUBSTRATE-001, ARCH-PROTOCOL-050). */
export interface ChildSessionRunEvidence {
  /** The child's current run; absent for a child that has recorded none. */
  readonly run?: Pick<ChildSessionRun, "status" | "interruptionReason">
  /** Who that run is, which the child's own view names. */
  readonly agent?: SubagentIdentity
}

export async function readChildSessionRunEvidence(reader: AsyncEventStateReadSurface, sessionId: string): Promise<ChildSessionRunEvidence> {
  const history = installedChildSessionHistory()
  const run = (await history.readRuns(reader, sessionId)).at(-1)
  if (run === undefined) return {}
  return {
    run: { status: run.status, ...(run.interruptionReason ? { interruptionReason: run.interruptionReason } : {}) },
    agent: {
      persona: subagentDisplayLabel({ persona: run.agentType, fork: run.fork }) ?? run.agentType,
      ...(run.model === undefined ? {} : { model: run.model }), ...(run.effort === undefined ? {} : { effort: run.effort }),
    },
  }
}

/** Whether a workflow agent accepts input: its session serves the current
 *  conversation of an unfinished attempt, in a run that takes messages. A
 *  stop of the service returns an interrupted attempt from running to pending
 *  and keeps its conversation, and a Resume or a message continues it there
 *  (PI-INTERACTION-044). A pending attempt that has not started names no
 *  conversation. A canceled run keeps the state of its attempts, so only the
 *  run says that it is final (PI-INTERACTION-115). */
export async function workflowMemberActive(reader: AsyncEventStateReadSurface, session: Extract<Session, { kind: "workflow-agent" }>): Promise<boolean> {
  const member = session.workflowMembership
  const attempt = await workflowRunReader(reader).readMemberAttempt(member.workflowId, { attemptId: member.attemptId, conversationId: session.conversationId })
  if (attempt?.conversationId !== session.conversationId || (attempt.state._tag !== "running" && attempt.state._tag !== "pending")) return false
  const [statuses, run] = await Promise.all([readWorkflowControlStatuses(reader, [member.workflowId]), workflowRunReader(reader).read(member.workflowId)])
  return workflowInteractionRefusal(statuses.get(member.workflowId), await readChildStop(reader, run?.launchedFrom)) === undefined
}

/** The actions of a workflow agent's row, live or durable. An agent that
 *  accepts no input (`workflowMemberActive`) is read-only. */
export function workflowMemberActions(lifecycleState: SessionLifecycleState, evidence: { readonly memberActive?: boolean; readonly chatTurnEnd?: ChatTurnEnd; readonly continuationOwed?: boolean }): readonly ("session.send" | ChatSessionAction)[] {
  return evidence.memberActive ? ["session.send", ...chatSessionActions("workflow-agent", lifecycleState, evidence.chatTurnEnd, evidence.continuationOwed)] : ["session.delete"]
}

/** Why a Resume of a final subagent refuses, or nothing for a child that is
 *  not final. Every Resume reads it before it touches a host or a sign-in. */
export function subagentFinalRefusal(status: ChildRunStatus | undefined): string | undefined {
  if (status === undefined || !isFinalSubagentRun(status)) return undefined
  return status === "completed" ? "This assignment is complete. Send a message to start a new assignment instead of resuming." : SUBAGENT_CANCELED_REFUSAL
}

export const SUBAGENT_CANCELED_REFUSAL = "This subagent was canceled and is final. It cannot resume."

/** A running child or one that continues on its own admits Interrupt and
 *  Cancel, not Resume. A stopped child admits Resume and Cancel unless
 *  it is final. A message after completion starts a new assignment
 *  (PI-AGENT-072, PI-INTERACTION-095, ARCH-SESSIONS-016). */
export function subagentSessionActions(lifecycleState: SessionLifecycleState, evidence?: ChildSessionRunEvidence, continuationOwed = false): readonly SubagentSessionAction[] {
  const run = evidence?.run
  if (run?.status === "completed") return ["session.send", "session.delete"]
  if (continuationOwed || (run?.status === "created" && lifecycleState === "active")) {
    return ["session.send", "subagent.interrupt", "background.terminate", "session.delete"]
  }
  const waiting = run?.status === "paused" || (run?.status === "interrupted" && run.interruptionReason === "runtime_restarted")
  const resumable = waiting || (run !== undefined && !isFinalSubagentRun(run.status) && lifecycleState === "inactive")
  return [
    ...(resumable && waiting ? ["session.send" as const] : []),
    ...(resumable ? ["subagent.resume" as const] : []),
    ...(resumable ? ["background.terminate" as const] : []),
    "session.delete",
  ]
}

/** Who stopped a subagent's run, from the run's own terminal status. */
export function subagentStoppedBy(evidence: ChildSessionRunEvidence | undefined): StoppedBy | undefined {
  const status = evidence?.run?.status
  return status === "stopped" ? "person" : status === "cancelled" ? "agent" : undefined
}

/** Projects who the current run is, and the ledger's terminal outcome without conflating it with action admission. */
export function subagentRunFields(evidence: ChildSessionRunEvidence | undefined): Pick<Extract<ChildSessionRow, { kind: "subagent" }>, "agent" | "runOutcome"> {
  const status = evidence?.run?.status
  return {
    ...(evidence?.agent === undefined ? {} : { agent: evidence.agent }),
    ...(status === undefined || status === "created" || status === "paused" || status === "interrupted" ? {} : { runOutcome: status }),
  }
}
