import type { PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import type { DefinitionLineageView } from "../../../workflows/run/definition-provenance-projection.js"
import type { WorkflowCapabilityBoundary, WorkflowLaunchBindingSchema, WorkflowRunSettingsSchema } from "../../../workflows/run/run-facts.js"

/** The control authority of an interrupter: a person, then the parent
 *  agent, then the runtime and every other cause. A lower rank wins. */
export const interruptRank = (by: TurnInterruption | WorkflowRunCut["by"]): number => by === "person" ? 0 : by === "agent" ? 1 : 2

/** Selects one cut with person-first control authority; equal actors retain their original evidence. */
export function strongestInterrupt<T extends { readonly by: TurnInterruption | WorkflowRunCut["by"] }>(cuts: readonly (T | undefined)[]): T | undefined {
  return cuts.filter((cut): cut is T => cut !== undefined).toSorted((a, b) => interruptRank(a.by) - interruptRank(b.by))[0]
}
import type { TurnInterruption } from "../conversation/turn-end-record.js"

/** Who interrupted a workflow run, and when. With `scope`, single agents were
 *  handed back since, so the cut only holds the agents that have not started. */
export type WorkflowRunCut<By extends PausedBy | "replacement" = PausedBy | "replacement"> = { readonly by: By; readonly timestamp: number; readonly scope?: "unstarted" }

/** The run cut after `recorded` follows `current`, for the live run and for
 *  the fold of its record alike. A release clears any cut, and a narrowed cut
 *  replaces the cut that it narrows. A cut of the whole run replaces the
 *  current one only when its author ranks above the current author (person,
 *  then parent agent, then runtime), so a person's cut yields only to a
 *  release. Over a narrowed cut it interrupts the run again, so it takes the
 *  new time and keeps the stronger author. */
export function nextRunCut<By extends PausedBy | "replacement">(current: WorkflowRunCut<By> | null, recorded: WorkflowRunCut<By> | null): WorkflowRunCut<By> | null {
  if (current === null || recorded === null || recorded.scope !== undefined) return recorded
  const strongest = strongestInterrupt([current, recorded]) ?? current
  return current.scope === undefined ? strongest : { by: strongest.by, timestamp: recorded.timestamp }
}

/** Configuration and current invocation ownership, independent of replaceable VM control roots. */
export type WorkflowRunRecord = typeof WorkflowRunSettingsSchema.Type & {
  readonly launchedFrom: typeof WorkflowLaunchBindingSchema.Type
}

/** Workflow-keyed reads. Missing records return null; unreadable durable facts report their decoding error. */
export interface WorkflowRunReader {
  readCut(workflowId: string): Promise<WorkflowRunCut | null>
  readAttempt(workflowId: string, attemptId: string): Promise<import("../../../workflows/control-facts/graph-types.js").Attempt | null>
  /** The attempt that a member session serves now (refer to
   *  `servedAttempts`), else the attempt that opened the session. */
  readMemberAttempt(workflowId: string, member: { readonly attemptId: string; readonly conversationId: string }): Promise<import("../../../workflows/control-facts/graph-types.js").Attempt | null>
  read(workflowId: string): Promise<WorkflowRunRecord | null>
  /** The run while it can still take a turn: null when it is missing,
   *  deleted, or completed. */
  readOpen(workflowId: string): Promise<WorkflowRunRecord | null>
  readRequest(workflowId: string): Promise<string | null>
  readCreationRequest(workflowId: string): Promise<string | null>
  /** The boundary the launch recorded, or undefined when it recorded none. */
  readCapabilityBoundary(workflowId: string): Promise<WorkflowCapabilityBoundary | undefined>
  readDefinitionLineage(workflowId: string): Promise<DefinitionLineageView>
  /** Current launch bindings determine which runs a chat owns, including zero-member runs. */
  listForParent(parentSessionId: string): Promise<readonly { readonly workflowId: string; readonly run: WorkflowRunRecord }[]>
  /** All owned run ids in registration order, or null if an owned run cannot be read. */
  listForDeletion(parentSessionId: string): Promise<readonly string[] | null>
  list(): Promise<readonly { readonly workflowId: string; readonly run: WorkflowRunRecord }[]>
  /** Every run that can still take a turn, in registration order. */
  listOpen(): Promise<readonly { readonly workflowId: string; readonly run: WorkflowRunRecord }[]>
  /** The workflows whose run, or whether it can still take a turn, a
   *  committed batch changes. Makes no read. */
  changedRuns(events: readonly StoredFact[]): ReadonlySet<string>
}

/** Guarded edits of aggregate-owned settings. A concurrent control/configuration commit returns false. */
export interface WorkflowRunWriter {
  update(workflowId: string, edit: (current: WorkflowRunRecord) => WorkflowRunRecord | null, labelSource?: "user" | "generated" | "configuration"): Promise<boolean>
}
