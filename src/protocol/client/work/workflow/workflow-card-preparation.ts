import type { FrontendWorkflowView, WorkflowLiveView } from "../../../session/workflow-view-protocol-types.js"
import { adoptedBlocks } from "../../chat/chat-submissions.js"
import type { TranscriptChange } from "../../chat/transcript/transcript-store.js"
import { parseWorkflowLink } from "../../session/session-links.js"
import { agentGroupInFlight } from "../agent-group-summary.js"
import type { WorkflowModelSettingsReader, WorkflowModelSettingsRun } from "./workflow-model-settings.js"
import type { WorkflowReadings } from "./workflow-readings.js"
import { WORKFLOW_SURFACE_DOMAINS, workflowSurfaceReads } from "./workflow-surface.js"

/** The readings that a workflow card folds, by what a surface asks for. */
export interface WorkflowCardReadings {
  readonly detail: Pick<WorkflowReadings<WorkflowModelSettingsRun>, "view" | "prepare" | "onChange">
  readonly view: Pick<WorkflowReadings<FrontendWorkflowView>, "view" | "prepare" | "onChange">
  readonly live: Pick<WorkflowReadings<WorkflowLiveView>, "prepare">
}

export interface WorkflowCardPreparation {
  /** Reads the workflow of each running card that the change delivered. */
  observe(change: TranscriptChange): void
  dispose(): void
}

/** Keeps the first frame of a workflow card complete before the card mounts
 *  (PI-INTERACTION-236). A transcript change that delivers a running card
 *  reads its workflow, and each change of a kept workflow reads the models
 *  that its agents run on or start with, because a model name that arrives
 *  late moves the columns of its card. */
export function createWorkflowCardPreparation(deps: {
  readonly readings: WorkflowCardReadings
  /** Follows the role readings of these sessions until the release. */
  readonly keepRoles: (sessionIds: readonly string[]) => () => void
  readonly settings: Pick<WorkflowModelSettingsReader, "ensure">
}): WorkflowCardPreparation {
  const { detail, view } = deps.readings
  const keptRoles = new Map<string, () => void>()

  function prepareModels(workflowId: string): void {
    const plan = view.view(workflowId)
    const loaded = plan?.attemptsStatus === "loaded" ? plan : undefined
    const sessions = new Map(loaded?.attempts.map(({ id, sessionId }) => [id, sessionId]))
    const agents = loaded?.tree.nodes.filter((node) => node.kind === "agent") ?? []
    const sessionIds = agents.flatMap(({ currentAttemptId }) => (currentAttemptId === undefined ? undefined : sessions.get(currentAttemptId)) ?? [])
    const release = keptRoles.get(workflowId)
    if (sessionIds.length > 0) keptRoles.set(workflowId, deps.keepRoles(sessionIds))
    else keptRoles.delete(workflowId)
    // Released after the new hold, so a session in both keeps its reading.
    release?.()
    const run = detail.view(workflowId)
    // A completed run starts no agent, and the runtime refuses its settings.
    if (run && loaded?.state !== "completed" && agents.some(({ disposition }) => disposition === "pending" || disposition === "conditional")) deps.settings.ensure(run)
  }
  const stops = [view.onChange(prepareModels), detail.onChange(prepareModels)]

  return {
    observe(change) {
      for (const block of adoptedBlocks(change)) {
        if (block.kind !== "agentGroup" || !agentGroupInFlight(block)) continue
        const workflowId = parseWorkflowLink(block.linkUri)?.workflowId
        if (workflowId === undefined) continue
        const reads = workflowSurfaceReads({ kind: "card", status: block.status, hasChoices: false })
        for (const domain of WORKFLOW_SURFACE_DOMAINS) if (reads[domain]) deps.readings[domain].prepare(workflowId)
      }
    },
    dispose() {
      for (const stop of stops) stop()
      for (const release of keptRoles.values()) release()
      keptRoles.clear()
    },
  }
}
