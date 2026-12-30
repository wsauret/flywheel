/**
 * The model settings of a workflow run that every client shows: each agent
 * record that the run declares, once, grouped by phase, with the model and
 * effort that the runtime resolves for it and whether the person chose it
 * (PI-MODEL-042). Every read and write addresses the run's workflow scope of
 * the model-assignment calls, so a client calculates no pair itself.
 */

import type { ModelAssignmentRow } from "../../../auth/model-assignment-protocol-types.js"
import { modelSeatLabel } from "../../../auth/role-protocol-types.js"
import type { RuntimeAuthView } from "../../../auth/auth-status-protocol-types.js"
import type { RuntimeClient } from "../../../runtime/app-service-types.js"
import type { WorkflowTree } from "../../../session/workflow-view-protocol-types.js"
import { READING, type Reading } from "../../../runtime/reading.js"
import { workflowSection, type WorkflowSection } from "./workflow-outline.js"

/** How a run-wide choice affects sessions that have already started. */
export const WORKFLOW_MODEL_CONTEXT = "A change also reaches running agents on their next request, except those with a model of their own."

/** One phase of the settings: its declared records in run order. Each row's
 *  `label` is the record id. */
interface WorkflowModelSettingsPhase extends WorkflowSection {
  readonly phaseId: string
  readonly rows: readonly ModelAssignmentRow[]
}

/** A section replaces a matching phase heading only when they are adjacent. */
export function workflowModelPhaseHeading(phase: WorkflowModelSettingsPhase): boolean {
  return phase.rows.length > 1 && !(phase.sectionStart && phase.section === phase.phaseId)
}

/** A simple phase shares its row with its record. Keep both names when they differ. */
export function workflowModelRowLabel(phase: WorkflowModelSettingsPhase, row: ModelAssignmentRow): string {
  return phase.rows.length === 1 && phase.phaseId !== row.label ? `${phase.phaseId} · ${row.label}` : row.label
}

export interface WorkflowModelSettings {
  /** Whether the run declares any record that can start. */
  readonly declares: boolean
  /** The phases of the records that have a pair. While no model can serve
   *  the run's profile, only the records that the person chose a pair for
   *  have one. */
  readonly phases: readonly WorkflowModelSettingsPhase[]
  /** The row of each record, by record id. */
  readonly records: ReadonlyMap<string, ModelAssignmentRow>
}

/** Reads the run's records and their rows. Rejects when the run is gone or
 *  completed. */
export async function readWorkflowModelSettings(client: Pick<RuntimeClient, "query">, workflowId: string): Promise<WorkflowModelSettings> {
  const { records } = await client.query({ type: "workflow.modelRecords", workflowId })
  const rows = records.length === 0 ? [] : await client.query({ type: "modelAssignments", scope: { kind: "workflow", workflowId }, slots: records.map(({ roleId }) => ({ kind: "role" as const, roleId })) })
  const bySeat = new Map(rows.map((row) => [row.slot.roleId, row]))
  const phases: (WorkflowSection & { phaseId: string; rows: ModelAssignmentRow[] })[] = []
  const byRecord = new Map<string, ModelAssignmentRow>()
  for (const record of records) {
    const row = bySeat.get(record.roleId)
    if (row === undefined) continue
    byRecord.set(record.definitionId, row)
    const previous = phases.at(-1)
    if (previous?.phaseId === record.phaseId) previous.rows.push(row)
    else phases.push({ phaseId: record.phaseId, ...workflowSection(record.section, previous?.section), rows: [row] })
  }
  return { declares: records.length > 0, phases, records: byRecord }
}

/** What a client says in place of the rows of a run's settings that have
 *  none. */
export function workflowModelSettingsEmptyText(settings: Pick<WorkflowModelSettings, "declares">): string {
  return settings.declares ? "No model can serve this workflow's agents now." : "This workflow has no agents that can start."
}

/** The fields of a run's held detail that its settings follow: a person's
 *  choice changes its role assignments, and new eligibility of its profile
 *  changes its auth. The role assignments are only compared. */
export interface WorkflowModelSettingsRun {
  readonly workflowId: string
  readonly roleAssignments: unknown
  readonly auth: RuntimeAuthView | null
}

/** The catalog revision of a profile, which changes when the models that
 *  the profile can use change. */
export function catalogRevision(auth: RuntimeAuthView): string {
  return `${auth.profile.id}:${auth.eligibilityRevision}`
}

/** The model settings of the runs that cards show, which name the pair that
 *  each agent that has not started will start with. */
export interface WorkflowModelSettingsCache {
  /** The pair that the agents of record `definitionId` start with. It is
   *  unread until the run's settings were read once, and a ready undefined
   *  when they give the record no pair. A run is read the first time a card
   *  asks, and again each time its held detail changes its settings or the
   *  catalog of its profile. The last answer stays while that read runs. */
  pendingLabel(run: WorkflowModelSettingsRun | null | undefined, definitionId: string | undefined): Reading<string | undefined>
}

/** The cache with the read that a card's first frame needs before it asks. */
export interface WorkflowModelSettingsReader extends WorkflowModelSettingsCache {
  /** Reads the run's settings unless they already answer for its detail. */
  ensure(run: WorkflowModelSettingsRun): void
}

/** A cache over `client`. `track` runs on each read and `changed` after each
 *  read lands, so a client's reactive owner reads the pair again. */
export function createWorkflowModelSettingsCache(client: Pick<RuntimeClient, "query">, signal: { readonly track: () => void; readonly changed: () => void }): WorkflowModelSettingsReader {
  // Each run's newest read: the detail it answers for, and the settings of
  // the last read that landed, which stay while a newer read is out. A reply
  // to a read that a newer one replaced is dropped, and a failed read leaves
  // no key, so the next demand reads again.
  interface HeldRead { key: string | undefined; settings: WorkflowModelSettings | undefined }
  const held = new Map<string, HeldRead>()
  const read = (workflowId: string, key: string): void => {
    const entry: HeldRead = { key, settings: held.get(workflowId)?.settings }
    held.set(workflowId, entry)
    void readWorkflowModelSettings(client, workflowId).then((settings) => {
      if (held.get(workflowId) !== entry) return
      entry.settings = settings
      signal.changed()
    }, () => {
      if (held.get(workflowId) === entry) entry.key = undefined
    })
  }
  function ensure(run: WorkflowModelSettingsRun): void {
    const key = JSON.stringify([run.roleAssignments, run.auth === null ? null : catalogRevision(run.auth)])
    if (held.get(run.workflowId)?.key !== key) read(run.workflowId, key)
  }
  return {
    ensure,
    pendingLabel(run, definitionId) {
      if (!run || definitionId === undefined) return READING
      signal.track()
      ensure(run)
      const settings = held.get(run.workflowId)?.settings
      if (settings === undefined) return READING
      const row = settings.records.get(definitionId)
      return { kind: "ready", value: row === undefined ? undefined : modelSeatLabel(row) }
    },
  }
}

/** The record that the agent of `agentNodeId` runs, from the run's tree. */
export function workflowAgentRecord(tree: Pick<WorkflowTree, "nodes"> | undefined, agentNodeId: string): string | undefined {
  const node = tree?.nodes.find((candidate) => candidate.id === agentNodeId)
  return node?.kind === "agent" ? node.definitionId : undefined
}
