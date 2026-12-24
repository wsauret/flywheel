import type { AsyncEventStateReadSurface, EventStoreAppend, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseWorkflowRunFact, type WorkflowRunFact } from "../../../workflows/run/run-facts.js"
import type { SessionManager } from "../../session/manager.js"
import type { WorkflowRunCut, WorkflowRunWriter } from "../../session/metadata/workflow-run-record.js"
import { createWorkflowRunReader } from "./runs/run-record.js"
import type { WorkflowPublication } from "../../session/control/children/child-session-publication.js"
import { parseWorkflowSessionFact, type WorkflowSessionFact } from "../../../workflows/vm/facts/session-facts.js"
import { buildQueueDeletedFact } from "../../../workflows/view/view-facts.js"
import { isRecord } from "../../../infra/guards/record.js"

export const workflowAccounting = {
  factTypes: ["workflow.run.registered", "workflow.run.adopted"],
  ancestry({ type, aggregateId, payload }: Pick<StoredFact, "type" | "aggregateId" | "payload">): { readonly owner: string; readonly parent: string } | null {
    if (!this.factTypes.includes(type)) return null
    const parent = isRecord(payload.launchedFrom) ? payload.launchedFrom.parentSessionId : undefined
    return typeof parent === "string" && parent !== "" ? { owner: aggregateId, parent } : null
  },
}

/** Registration precedes the initial control batch, so the root's position includes it. */
export function workflowRegistration(input: WorkflowPublication, executionCwd: string, now: string): readonly WorkflowSessionFact[] {
  const name = input.summary ?? input.description
  return [parseWorkflowRunFact({
    type: "workflow.run.registered", version: 1, actor: "flywheel",
    payload: {
      settings: {
        workflowDefinitionId: input.workflowDefinitionId, executionCwd,
        label: name, name, createdAt: now, lastUpdated: now,
        ...(input.summary !== undefined ? { shortLabel: input.summary } : {}),
        ...(input.authProfileId !== undefined ? { authProfileId: input.authProfileId } : {}),
        roleAssignments: { defaults: input.initialRoles, overrides: {} },
      },
      request: input.description, launchedFrom: input.launchedFrom,
      ...(input.capabilityBoundary === undefined ? {} : { capabilityBoundary: input.capabilityBoundary }),
    },
  }), ...input.facts.map((fact) => fact.type === "workflow.control.initialized"
    ? parseWorkflowSessionFact({ ...fact, payload: { control: { ...fact.payload.control, aggregateSeq: fact.payload.control.aggregateSeq + 1 } } })
    : fact)]
}

/** Only committed attempt-start control authorizes a current member session. */
export function startedWorkflowAttempt(facts: readonly WorkflowSessionFact[]): { readonly attemptId: string; readonly conversationId: string } | null {
  const terminal = facts.at(-1)
  return terminal?.type === "workflow.control.committed" && terminal.payload.event.type === "ATTEMPT_STARTED" ? terminal.payload.event : null
}

/** Outcome commits can finish admitted work after deletion has sealed new admission. */
export function workflowSettlement(facts: readonly WorkflowSessionFact[]): boolean {
  const last = facts.at(-1)
  return last?.type === "workflow.run.cut.updated" && last.payload.cut !== null
    || last?.type === "workflow.control.committed" && ["ABORT", "PAUSE", "ATTEMPT_FAILED", "ATTEMPT_SUCCEEDED"].includes(last.payload.event.type)
}

/** The append that records or releases a run cut, urgent as an interrupt is.
 *  A release is urgent too, because the run's clock compares its position with
 *  the members' facts (`createWorkflowDurationReader`): urgent items keep their
 *  order, so the interrupt of one member cannot carry that member's facts
 *  ahead of a release that is still queued. */
export function workflowCutAppend(workflowId: string, cut: WorkflowRunCut | null): EventStoreAppend {
  return { ...workflowRunAppend(workflowId, { type: "workflow.run.cut.updated", version: 1, actor: "flywheel", payload: { cut } }), urgent: true }
}

export async function workflowIsDeleted(reader: AsyncEventStateReadSurface, workflowId: string): Promise<boolean> {
  return (await reader.readSlice({ aggregateId: `workflow:${workflowId}`, types: ["workflow.run.deleted"], limit: 1 })).facts.length > 0
}

export function workflowDeletion(workflowId: string, now: number): readonly EventStoreAppend[] {
  return [
    { ...workflowRunAppend(workflowId, { type: "workflow.run.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: new Date(now).toISOString() } }, now), inFlight: [{ op: "clear_session" }] },
    { aggregateId: `workflow:${workflowId}`, sessionId: workflowId, timestamp: now, ...buildQueueDeletedFact() },
  ]
}

/** Validates a run companion and addresses it to its non-session workflow owner. */
function workflowRunAppend(workflowId: string, fact: WorkflowRunFact, timestamp = Date.now()): EventStoreAppend {
  const parsed = parseWorkflowRunFact(fact)
  return { aggregateId: `workflow:${workflowId}`, sessionId: workflowId, timestamp, ...parsed }
}

/** Publishes settings through the same structural authority as attempt start and deletion. */
export function createWorkflowRunWriter(reader: AsyncEventStateReadSurface, commit: SessionManager["commitWorkflow"]): WorkflowRunWriter {
  const runs = createWorkflowRunReader(reader)
  return {
    async update(workflowId, edit, labelSource = "configuration") {
      const expectedSeq = await reader.aggregateSeq(`workflow:${workflowId}`) + 1
      const current = await runs.read(workflowId)
      if (!current || (labelSource === "generated" && current.userNamed)) return false
      const next = edit(current)
      if (!next) return false
      const { launchedFrom: _binding, ...settings } = next
      const result = await commit({ workflowId, events: [{
        ...workflowRunAppend(workflowId, {
          type: "workflow.run.settings.updated", version: 1, actor: "flywheel",
          payload: { settings: { ...settings, ...(labelSource === "user" ? { userNamed: true } : {}), lastUpdated: new Date().toISOString() }, labelSource },
        }),
        expectedSeq,
      }] })
      return result.kind === "stored"
    },
  }
}
