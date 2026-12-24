import { Schema } from "effect"
import { AuthProfileIdSchema } from "../../infra/platform/auth-profile-id-schema.js"
import { defineFact, factTypes, type FactFolder } from "../../infra/substrate/facts/event-registry.js"
import { RoleAssignmentSnapshotSchema } from "../../infra/providers/role-settings.js"

/** The one aggregate that holds a workflow run's control and run facts. */
export function workflowAggregateId(sessionId: string): string {
  return `workflow:${sessionId}`
}

export const WorkflowLaunchBindingSchema = Schema.Struct({
  parentSessionId: Schema.NonEmptyString,
  conversationId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  workflowDefinitionId: Schema.optionalKey(Schema.NonEmptyString),
  description: Schema.optionalKey(Schema.String),
})

/** The capability boundary of the agent that launched a run, which every start of the run keeps (PI-AGENT-121).
 *  `ceiling` names the only modules the run may use; without it, the run may use every module. `unattended` marks a
 *  run that no person reads. The ceiling holds plain strings, so a module id that a later version removes leaves the
 *  fact readable and admits nothing. */
export const WorkflowCapabilityBoundarySchema = Schema.Struct({
  ceiling: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  unattended: Schema.optionalKey(Schema.Literal(true)),
})
export type WorkflowCapabilityBoundary = typeof WorkflowCapabilityBoundarySchema.Type

/** Run configuration survives control-root replacement. Registration records the original request and binding once. */
export const WorkflowRunSettingsSchema = Schema.Struct({
  workflowDefinitionId: Schema.NonEmptyString,
  label: Schema.String,
  shortLabel: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  userNamed: Schema.optionalKey(Schema.Literal(true)),
  createdAt: Schema.String,
  lastUpdated: Schema.String,
  executionCwd: Schema.optionalKey(Schema.String),
  authProfileId: Schema.optionalKey(AuthProfileIdSchema),
  roleAssignments: RoleAssignmentSnapshotSchema,
  /** What the conversion of a workflow that was stored as a session named. Nothing reads it, and the strict decode
   *  accepts it. Compatibility: last written by v0.1.7. */
  historicalResidualAggregateId: Schema.optionalKey(Schema.NonEmptyString),
})

const WorkflowRunRegisteredSchema = defineFact({
  type: "workflow.run.registered", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    settings: WorkflowRunSettingsSchema,
    request: Schema.NullOr(Schema.String),
    launchedFrom: WorkflowLaunchBindingSchema,
    /** Absent in every run registered before launches recorded their boundary, and in every run whose launcher had
     *  the whole boundary. Absence is the whole boundary, so the earlier shape needs no conversion. */
    capabilityBoundary: Schema.optionalKey(WorkflowCapabilityBoundarySchema),
  }),
})
const WorkflowRunSettingsUpdatedSchema = defineFact({
  type: "workflow.run.settings.updated", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ settings: WorkflowRunSettingsSchema, labelSource: Schema.Literals(["user", "generated", "configuration"]) }),
})
const WorkflowRunAdoptedSchema = defineFact({
  type: "workflow.run.adopted", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ launchedFrom: WorkflowLaunchBindingSchema, lastUpdated: Schema.String }),
})
const WorkflowRunDeletedSchema = defineFact({
  type: "workflow.run.deleted", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ lastUpdated: Schema.String }),
})
const WorkflowRunCutUpdatedSchema = defineFact({
  type: "workflow.run.cut.updated", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ cut: Schema.NullOr(Schema.Struct({
    by: Schema.Literals(["person", "agent", "runtime", "replacement"]), timestamp: Schema.Number,
    /** Set once a Resume or a message continued single agents of an interrupted run: the cut then only holds the
     *  agents that have not started. Absent in every cut of the whole run, which is the shape that every earlier
     *  release wrote, so the earlier shape needs no conversion. */
    scope: Schema.optionalKey(Schema.Literal("unstarted")),
  })) }),
})
/** Whether `cut` interrupts the whole run. A cut that only holds the agents
 *  that have not started leaves the agents that a person or the parent
 *  handed back at work. */
export function interruptsRun<Cut extends { readonly scope?: "unstarted" }>(cut: Cut | null | undefined): cut is Cut {
  return cut !== null && cut !== undefined && cut.scope === undefined
}
export const WorkflowRunFactSchemas = [
  WorkflowRunRegisteredSchema, WorkflowRunSettingsUpdatedSchema, WorkflowRunAdoptedSchema, WorkflowRunDeletedSchema, WorkflowRunCutUpdatedSchema,
] as const
export const WORKFLOW_RUN_FACT_FOLDERS: readonly FactFolder[] = [
  { type: "workflow.run.registered", path: ["settings", "executionCwd"] },
  { type: "workflow.run.settings.updated", path: ["settings", "executionCwd"] },
]
/** Run facts share the workflow aggregate with control history but belong to
 * no control epoch, so they never prove or replace a control root. A run that
 * v0.1.0 to v0.1.7 registered for a workflow from before control facts
 * existed holds only these facts. */
export const WORKFLOW_RUN_FACT_TYPES = factTypes(WorkflowRunFactSchemas)
const WorkflowRunFactSchema = Schema.Union(WorkflowRunFactSchemas)
export type WorkflowRunFact = typeof WorkflowRunFactSchema.Type

/** Strict decoder for current run writes and the run projection. */
export function parseWorkflowRunFact(value: unknown): WorkflowRunFact {
  return Schema.decodeUnknownSync(WorkflowRunFactSchema, { onExcessProperty: "error" })(value)
}
