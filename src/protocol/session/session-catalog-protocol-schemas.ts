import { Schema } from "effect"
import { WorkflowMembershipSchema } from "../../infra/definitions/workflow/session-workflow-membership.js"
import { ModelSpeedSchema } from "../../infra/providers/llm/models/model-speed.js"
import { CAPACITY_WAIT_REASONS, SESSION_NOTICE_PRESENTATION_IDS } from "../../infra/substrate/events/error-presentation.js"
import type { SessionCatalogError, SessionRow } from "../runtime/app-service-types.js"

const SessionNoticeSchema = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  presentation: Schema.Literals(SESSION_NOTICE_PRESENTATION_IDS),
  severity: Schema.Union([Schema.Literal("info"), Schema.Literal("warning"), Schema.Literal("error")]),
  title: Schema.String,
  message: Schema.String,
  startedAt: Schema.Number,
  updatedAt: Schema.Number,
  retry: Schema.optionalKey(Schema.Struct({ count: Schema.Number, maxRetries: Schema.optionalKey(Schema.Number), delayMs: Schema.optionalKey(Schema.Number), nextAttemptAt: Schema.optionalKey(Schema.Number) })),
  wait: Schema.optionalKey(Schema.Struct({ speed: Schema.optionalKey(ModelSpeedSchema), agentName: Schema.String, continuesAt: Schema.Number, model: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.Literals(CAPACITY_WAIT_REASONS)), answer: Schema.optionalKey(Schema.String) })),
  action: Schema.optionalKey(Schema.Struct({ label: Schema.String, command: Schema.optionalKey(Schema.String) })),
})

export const ActivitySchema = Schema.Union([Schema.Literal("absent"), Schema.Literal("idle"), Schema.Literal("awaiting_user"), Schema.Literal("waiting"), Schema.Literal("thinking"), Schema.Literal("generating"), Schema.Literal("executing_tools")])
const SessionCatalogRowMetadataSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  shortTitle: Schema.optionalKey(Schema.String),
  lifecycleState: Schema.Union([Schema.Literal("active"), Schema.Literal("inactive")]),
  notices: Schema.Array(SessionNoticeSchema),
  lastUpdated: Schema.String,
  executionCwd: Schema.String,
  createdAt: Schema.optionalKey(Schema.String),
  parentSessionId: Schema.optionalKey(Schema.String),
  parentToolUseId: Schema.optionalKey(Schema.String),
  stoppedBy: Schema.optionalKey(Schema.Literals(["person", "agent"])),
  childSessionIds: Schema.optionalKey(Schema.Array(Schema.String)),
  activity: Schema.optionalKey(ActivitySchema),
  degraded: Schema.optionalKey(Schema.Literal(true)),
  unavailableFields: Schema.optionalKey(Schema.Array(Schema.String)),
})
const SessionCatalogLoadingRowSchema = SessionCatalogRowMetadataSchema.pipe(Schema.fieldsAssign({ totalsLoading: Schema.Literal(true) }))
const SessionCatalogReadyRowSchema = SessionCatalogRowMetadataSchema.pipe(Schema.fieldsAssign({
  totalsLoading: Schema.Literal(false),
  totalsUpdating: Schema.optionalKey(Schema.Literal(true)),
  totalCost: Schema.Number,
  totalBilledCost: Schema.Number,
  priceUnavailable: Schema.Boolean,
  totalTokens: Schema.Number,
  contextPercent: Schema.Number,
  contextPromptTokens: Schema.Number,
  compactionTriggerTokens: Schema.optionalKey(Schema.Number),
  durationMs: Schema.Number,
  diffStats: Schema.optionalKey(Schema.Struct({ added: Schema.Number, modified: Schema.Number, removed: Schema.Number })),
}))
const chatFields = {
  kind: Schema.Literal("chat"),
  step: Schema.optionalKey(Schema.String),
  inputMode: Schema.Struct({ kind: Schema.Literal("chat") }),
  admittedActions: Schema.optionalKey(Schema.Array(Schema.Literals(["chat.interrupt", "chat.resume", "session.delete"]))),
}
export const SessionCatalogRowSchema = Schema.Union([
  SessionCatalogLoadingRowSchema.pipe(Schema.fieldsAssign(chatFields)),
  SessionCatalogReadyRowSchema.pipe(Schema.fieldsAssign(chatFields)),
])
const subagentFields = {
  kind: Schema.Literal("subagent"),
  agent: Schema.optionalKey(Schema.Struct({ persona: Schema.String, model: Schema.optionalKey(Schema.String), effort: Schema.optionalKey(Schema.String) })),
  runOutcome: Schema.optionalKey(Schema.Literals(["completed", "partial", "failed", "cancelled", "stopped"])),
  inputMode: Schema.Struct({ kind: Schema.Literal("message") }),
  admittedActions: Schema.Array(Schema.Literals(["session.send", "subagent.interrupt", "subagent.resume", "background.terminate", "session.delete"])),
}
export const SubagentSessionRowSchema = Schema.Union([
  SessionCatalogLoadingRowSchema.pipe(Schema.fieldsAssign(subagentFields)),
  SessionCatalogReadyRowSchema.pipe(Schema.fieldsAssign(subagentFields)),
])
const memberFields = {
  kind: Schema.Literal("workflow-agent"),
  inputMode: Schema.Struct({ kind: Schema.Literal("message") }),
  workflowMembership: WorkflowMembershipSchema,
  admittedActions: Schema.Array(Schema.Literals(["session.send", "chat.interrupt", "chat.resume", "session.delete"])),
}
export const WorkflowAgentSessionRowSchema = Schema.Union([
  SessionCatalogLoadingRowSchema.pipe(Schema.fieldsAssign(memberFields)),
  SessionCatalogReadyRowSchema.pipe(Schema.fieldsAssign(memberFields)),
])
const ChildSessionRowSchema = Schema.Union([SubagentSessionRowSchema, WorkflowAgentSessionRowSchema])
const SessionRowSchema = Schema.Union([SessionCatalogRowSchema, ChildSessionRowSchema])
const SessionCatalogErrorSchema = Schema.Struct({
  sessionId: Schema.String,
  scope: Schema.Union([Schema.Literal("metadata"), Schema.Literal("budget"), Schema.Literal("diffStats"), Schema.Literal("duration"), Schema.Literal("fork"), Schema.Literal("output")]),
  reason: Schema.String,
})
export const SessionCatalogSnapshotSchema = Schema.Struct({
  rows: Schema.Array(SessionCatalogRowSchema),
  activeRuntimeCount: Schema.Number,
  errors: Schema.Array(SessionCatalogErrorSchema),
})

/** Totals for the requested sessions, listed or child alike: the summary
 *  projection reads them by id and never lists them. */
export interface RuntimeBackgroundSummaryResult {
  readonly rows: readonly SessionRow[]
  readonly errors: readonly SessionCatalogError[]
  readonly totalsLoading: boolean
  /** Each row's own average generation speed in tokens per second, by
   *  session id. A session without a measured speed has no entry. */
  readonly generationSpeeds: { readonly [sessionId: string]: number }
}

export const RuntimeBackgroundSummaryResultSchema: Schema.Codec<RuntimeBackgroundSummaryResult> = Schema.Struct({
  rows: Schema.Array(SessionRowSchema),
  errors: Schema.Array(SessionCatalogErrorSchema),
  totalsLoading: Schema.Boolean,
  generationSpeeds: Schema.Record(Schema.String, Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))),
})

/** The answer of a person's Resume of a workflow or a subagent. `starting`
 *  marks a Resume that its one-minute deadline answered after its commit
 *  point: it was accepted, and the work is starting again (PI-AGENT-140).
 *  `nothingToResume` marks a Resume that found nothing to continue, because
 *  the work runs and nothing it addressed waits: it changed nothing, and it
 *  is not an error (PI-AGENT-141). */
export const ResumeResultSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), starting: Schema.optionalKey(Schema.Literal(true)), nothingToResume: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
])
