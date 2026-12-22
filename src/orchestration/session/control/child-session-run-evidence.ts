import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { ChildRunStatus, ChildSessionRow, StoppedBy, SubagentSessionAction } from "../../../protocol/runtime/app-service-types.js"
import { installedChildSessionHistory } from "./module-session-operations.js"
import type { ChildSessionRun } from "../../module-contract/module-seams.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import type { ReplayedSession } from "../metadata/schemas.js"
import { readPlannedSessionContinuationAsync } from "../conversation/tree/planned-continuation-cell.js"
import type { SessionLifecycleState } from "../metadata/types.js"
import { isFinalSubagentRun } from "./child-continuation.js"

/** What a child's current run admits, read from the run projection: the one
 *  source the child's row, its parent's card, the replacement blockers, and
 *  resume admission all read (ARCH-SUBSTRATE-001, ARCH-PROTOCOL-050). */
export interface ChildSessionRunEvidence {
  /** The child's current run; absent for a child that has recorded none. */
  readonly run?: Pick<ChildSessionRun, "status" | "interruptionReason">
  /** Whether a planned continuation row authorizes the run to continue. */
  readonly continuationAuthorized: boolean
}

export async function readChildSessionRunEvidence(reader: AsyncEventStateReadSurface, sessionId: string): Promise<ChildSessionRunEvidence> {
  const history = installedChildSessionHistory()
  const run = (await history.readRuns(reader, sessionId)).at(-1)
  return {
    ...(run ? { run: { status: run.status, ...(run.interruptionReason ? { interruptionReason: run.interruptionReason } : {}) } } : {}),
    continuationAuthorized: await readPlannedSessionContinuationAsync(reader, sessionId) !== null,
  }
}

/** A workflow agent accepts input only for the running attempt it serves now. */
export async function workflowMemberActive(reader: AsyncEventStateReadSurface, session: Extract<ReplayedSession, { kind: "workflow-agent" }>): Promise<boolean> {
  const member = session.workflowMembership
  if (member.kind !== "attempt") return false
  const attempt = await workflowRunReader(reader).readMemberAttempt(member.workflowId, { attemptId: member.attemptId, conversationId: session.conversationId })
  return attempt?.state._tag === "running" && attempt.conversationId === session.conversationId
}

/** Why a Resume of a final subagent refuses, or nothing for a child that is
 *  not final. Every Resume reads it before it touches a host or a sign-in. */
export function subagentFinalRefusal(status: ChildRunStatus | undefined): string | undefined {
  if (status === undefined || !isFinalSubagentRun(status)) return undefined
  return status === "completed" ? "This subagent completed and is final. It cannot resume." : SUBAGENT_CANCELED_REFUSAL
}

export const SUBAGENT_CANCELED_REFUSAL = "This subagent was canceled and is final. It cannot resume."

/** A running child admits Interrupt and Cancel. Every inactive child that
 *  is not final admits explicit Resume and Cancel, also one whose
 *  continuation a successor or a capacity wait owes, because a Cancel
 *  retires that continuation; a final child admits neither (PI-AGENT-072,
 *  PI-INTERACTION-095, ARCH-SESSIONS-016). */
export function subagentSessionActions(lifecycleState: SessionLifecycleState, evidence?: ChildSessionRunEvidence, continuationOwed = false): readonly SubagentSessionAction[] {
  const run = evidence?.run
  if (run?.status === "created" && lifecycleState === "active") {
    return ["session.send", "subagent.interrupt", "background.terminate", "session.delete"]
  }
  const waiting = run?.status === "paused" || (run?.status === "interrupted" && run.interruptionReason === "runtime_restarted")
  const resumable = waiting || (run !== undefined && !isFinalSubagentRun(run.status) && lifecycleState === "inactive")
  return [
    ...(continuationOwed ? ["subagent.interrupt" as const] : []),
    ...(resumable && (waiting || evidence?.continuationAuthorized) ? ["session.send" as const] : []),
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

/** Projects the ledger's terminal outcome without conflating it with action admission. */
export function subagentRunOutcome(evidence: ChildSessionRunEvidence | undefined): Pick<Extract<ChildSessionRow, { kind: "subagent" }>, "runOutcome"> {
  const status = evidence?.run?.status
  return status === undefined || status === "created" || status === "paused" || status === "interrupted" ? {} : { runOutcome: status }
}
