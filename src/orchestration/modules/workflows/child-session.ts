import type { WorkflowWorkTarget, ModuleWorkControl, ModuleWorkflowRuns } from "../../module-contract/module-seams.js"
import { workflowProgress, workflowSummaryText } from "../../../protocol/client/work/workflow/workflow-progress.js"
import { loadQueueSnapshotFromReader } from "../../../workflows/vm/recovery/workflow-view.js"
import { frontendAttempts } from "../../session/metadata/frontend-attempts.js"
import { workflowAddressText } from "../../session/control/messaging/workflow-addressing.js"
import { workflowLaunchHost, type WorkflowLaunchHost } from "../../workflow-host/lifecycle/launch-operation-contract.js"
import { isFinalWorkflow, readChildCall } from "../../session/control/chat-session-run-evidence.js"
import { liveWorkflowControl } from "../../session/control/live-session-control.js"
import { readWorkflowControlStatuses } from "../../../workflows/vm/recovery/control-status.js"
import { workflowMembershipReader } from "../../session/metadata/workflow-membership.js"
import { retirePlannedSessionContinuation } from "../../session/control/planned-session-continuation.js"

function launchHost({ hosts }: WorkflowWorkTarget): WorkflowLaunchHost {
  const host = hosts.get(workflowLaunchHost)
  if (!host) throw new Error("Workflow child control requires a bound workflow launch host")
  return host
}

/** A loaded workflow's shared aggregate, conditional count, completed agents
 *  outside phases over a list, and current attempt. A session with no queue
 *  has no progress. */
async function workflowProgressLines({ workflowId, projectionReader }: WorkflowWorkTarget): Promise<readonly string[]> {
  const queue = await loadQueueSnapshotFromReader(projectionReader, workflowId)
  if (queue === null) return []
  const progress = workflowProgress({ attempts: frontendAttempts(queue), tree: queue.tree })
  const members = await workflowMembershipReader(projectionReader).list(workflowId)
  const { conditional, completed, current } = progress
  return [
    `progress: ${workflowSummaryText(progress)}${conditional > 0 ? `, ${conditional} run only if needed` : ""}`,
    ...(completed.length > 0 ? [`completed agents: ${completed.map((agent) => `${agent.id} (${agent.name})`).join(", ")}`] : []),
    ...(current ? [`current agent: ${current.id} (${current.name}), ${current.status}`] : []),
    ...members.map(({ sessionId, membership }) => `agent session: ${sessionId} | workflow ${workflowId} | ${membership.kind === "historical-follow-up" ? `follow-up ${membership.followUpId}` : `attempt ${membership.attemptId}`}`),
  ]
}

/** The workflows module's owner of its children: the Cancel of a person or
 *  of the parent agent, the parent agent's Resume, and the reads of its cut
 *  and progress. Progress reads the workflow's queue through its held
 *  projection on each call, and copies nothing into the parent. */
export const workflowWorkControl: ModuleWorkControl<WorkflowWorkTarget> = {
  restoreTracking: (input) => launchHost(input).restoreLaunchTracking(input.workflowId, input.tasks),
  // The Cancel answers canceled only when the launching call holds a
  // durable Cancel, this one's or an earlier one's (ARCH-SESSIONS-016). A
  // canceled workflow owes no continuation, so the rows that a planned
  // replacement left for it and that capacity waits left for its agents
  // retire, also when no host holds the run, and no wake runs it again.
  async stop(input) {
    await launchHost(input).stopLaunch(input.workflowId, input.by)
    const call = await readChildCall(input.projectionReader, input.run.launchedFrom)
    if (call?.stoppedBy) {
      const members = await workflowMembershipReader(input.projectionReader).list(input.workflowId)
      for (const sessionId of [input.workflowId, ...members.map((member) => member.sessionId)]) {
        await retirePlannedSessionContinuation({ reader: input.projectionReader, writer: input.writer, sessionId })
      }
      return { ok: true, status: call.stoppedBy === "agent" ? "cancelled" : "stopped" }
    }
    if ((await readWorkflowControlStatuses(input.projectionReader, [input.workflowId])).get(input.workflowId) === "completed") {
      return { ok: false, error: "This child completed; there is nothing to cancel." }
    }
    return { ok: false, error: "This workflow's Cancel was not recorded. Cancellation was not confirmed." }
  },
  resume: (input) => launchHost(input).resumeLaunch(input.workflowId, input.address, input.window, input.turnBudget),
  cut: (input) => launchHost(input).launchCut(input.workflowId),
  progress: workflowProgressLines,
  addresses: async (input) => {
    const cut = await launchHost(input).launchCut(input.workflowId)
    return workflowAddressText(input.projectionReader, input.workflowId, cut !== undefined && cut.kind !== "cancel" ? "interrupted" : undefined)
  },
}

/** A final workflow is settled. Finality reads control, never the queue,
 *  whose status a build before 2026-12-08 turned back to paused when it
 *  aborted a completed run (PI-INTERACTION-022). */
export const workflowWorkState: ModuleWorkflowRuns["state"] = async (input) => {
  const status = (await readWorkflowControlStatuses(input.projectionReader, [input.workflowId])).get(input.workflowId)
  if (isFinalWorkflow(status, await readChildCall(input.projectionReader, input.run.launchedFrom))) return "settled"
  if (status === "failed") return "interrupted"
  if (await workflowWorkControl.cut(input)) return "interrupted"
  return liveWorkflowControl(input.reader, input.workflowId) ? "running" : "idle"
}
