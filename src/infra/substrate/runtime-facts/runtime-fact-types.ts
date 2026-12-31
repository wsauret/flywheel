import { Schema } from "effect";
import { RequestPurposeSchema } from "../../providers/llm/usage/request-purpose.js";
import { MeasuredUsageEntrySchema, UnmeasuredUsageEntrySchema } from "../../providers/llm/usage/usage-entry.js";
import { evidenceResultPayload, evidenceOutputPayload, nestedContentWithinCap } from "./runtime-mutation-evidence.js";
import { ToolContentReferenceSchema } from "./tool-content.js";

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const ToolExecutionModeSchema = Schema.Union([Schema.Literal("foreground"), Schema.Literal("background")]);
const ToolTraceKindSchema = Schema.Union([Schema.Literal("tool"), Schema.Literal("subagent")]);

interface RuntimeFactDefinition<
  T extends string = string,
  V extends number = number,
  A extends "agent" | "flywheel" | "provider" = "agent" | "flywheel" | "provider",
  P extends Schema.Decoder<unknown, never> = Schema.Decoder<unknown, never>,
> {
  readonly type: T;
  readonly version: V;
  readonly actor: A;
  readonly payload: P;
}

function defineRuntimeFact<
  const T extends string,
  const V extends number,
  const A extends "agent" | "flywheel" | "provider",
  const P extends Schema.Decoder<unknown, never>,
>(definition: RuntimeFactDefinition<T, V, A, P>): RuntimeFactDefinition<T, V, A, P> {
  return definition;
}

const ModelTurnCompleted = defineRuntimeFact({
  type: "model.turn.completed",
  version: 1,
  actor: "provider",
  payload: Schema.Struct({
    providerSessionId: Schema.optionalKey(Schema.String),
    isError: Schema.Boolean,
    subtype: Schema.optionalKey(Schema.String),
    result: Schema.optionalKey(Schema.String),
    totalCostUsd: Schema.optionalKey(Schema.Number),
    billedCostUsd: Schema.optionalKey(Schema.Number),
    usage: Schema.optionalKey(UnknownRecordSchema),
    modelUsage: Schema.optionalKey(UnknownRecordSchema),
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
});

const ToolInputCompletedV2 = defineRuntimeFact({
  type: "tool.input.completed",
  version: 2,
  actor: "agent",
  payload: Schema.Struct({
    toolUseId: Schema.NonEmptyString,
    providerCallId: Schema.NonEmptyString,
    providerToolName: Schema.NonEmptyString,
    toolName: Schema.NonEmptyString,
    modelRequestId: Schema.NonEmptyString,
    input: UnknownRecordSchema,
    inputBytes: NonNegativeInt,
    inputSha256: Schema.String,
    inputPreview: Schema.String,
    executionMode: ToolExecutionModeSchema,
    traceKind: ToolTraceKindSchema,
    childHasOwnViewport: Schema.Boolean,
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
});

const ToolRuntimeInvocationRecordedV3 = defineRuntimeFact({
  type: "tool.runtime_invocation.recorded",
  version: 3,
  actor: "flywheel",
  payload: Schema.Struct({
    toolUseId: Schema.NonEmptyString,
    parentConversationId: Schema.NonEmptyString,
    parentEntryId: Schema.NonEmptyString,
    initiator: Schema.Literal("migration"),
    operation: Schema.Struct({
      kind: Schema.Literal("adoption"),
      workflowSessionId: Schema.NonEmptyString,
      workflowDefinitionId: Schema.NonEmptyString,
      summary: Schema.optionalKey(Schema.NonEmptyString),
    }),
  }),
});

const WorkflowToolResultCorrected = defineRuntimeFact({
  type: "workflow.tool_result.corrected",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({
    toolUseId: Schema.NonEmptyString,
    childSessionId: Schema.NonEmptyString,
    workflowDefinitionId: Schema.NonEmptyString,
    description: Schema.String,
    priorResultEventId: Schema.NonEmptyString,
    outcome: Schema.Union([Schema.Literal("ok"), Schema.Literal("error"), Schema.Literal("stopped"), Schema.Literal("cancelled")]),
    bytes: NonNegativeInt,
    sha256: Schema.String,
    preview: Schema.String,
  }),
});

/** An explicit Resume of a workflow whose launching call holds a Cancel:
 *  a person's (`by: "person"`) or the parent agent's. It names the result,
 *  a Cancel or the correction to one, that it passes, so the call waits
 *  again until a later result or correction lands. No automatic wake
 *  records one. Additive since 2026-11-19: a store without it keeps every
 *  Cancel current. */
const WorkflowToolResultResumed = defineRuntimeFact({
  type: "workflow.tool_result.resumed",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({
    toolUseId: Schema.NonEmptyString,
    childSessionId: Schema.NonEmptyString,
    resultEventId: Schema.NonEmptyString,
    by: Schema.Literals(["person", "agent"]),
  }),
});

// Tool text that may be stored as a session-scoped content-row reference
// instead of inline (tool output dedup). Hydration restores inline text.
const ToolContentTextSchema = Schema.Union([Schema.String, ToolContentReferenceSchema]);

/** A tool result whose text is inline. A nested result has no
 *  conversation-tree copy, so `content` holds its full text. */
const ToolResultRecordedV3 = defineRuntimeFact({
  type: "tool.result.recorded", version: 3, actor: "flywheel",
  payload: evidenceResultPayload(Schema.String).check(Schema.makeFilter(payload =>
    nestedContentWithinCap(payload.content, payload.parentToolUseId))),
});
/** The settled record of a command. An `mutates` command that settled after its
 *  result was recorded (a background or transferred command) also carries the
 *  evidence of the project edits it published at exit; its result has no other
 *  place for them. */
const ToolExecutionOutputRecordedV3 = defineRuntimeFact({
  type: "tool.execution_output.recorded", version: 3, actor: "flywheel",
  payload: evidenceOutputPayload(Schema.String),
});

/** The same facts with tool text that may be a content-row reference. */
const ToolResultRecordedV4 = defineRuntimeFact({
  type: "tool.result.recorded", version: 4, actor: "flywheel",
  payload: evidenceResultPayload(ToolContentTextSchema).check(Schema.makeFilter(payload =>
    nestedContentWithinCap(payload.content, payload.parentToolUseId))),
});
const ToolExecutionOutputRecordedV4 = defineRuntimeFact({
  type: "tool.execution_output.recorded", version: 4, actor: "flywheel",
  payload: evidenceOutputPayload(ToolContentTextSchema),
});

/** The reference-capable stored versions of the tool facts. Deliberately kept
 *  out of SESSION_RUNTIME_FACT_DEFINITIONS: projections consume only the
 *  hydrated inline shape, so reference-awareness never spreads past the hydration seam. These
 *  definitions are the write gate's and the hydrator's vocabulary for the
 *  stored shape. */
export const TOOL_CONTENT_REFERENCE_FACT_DEFINITIONS = [
  ToolResultRecordedV4,
  ToolExecutionOutputRecordedV4,
] as const;

type ToolContentReferenceFactDefinition = typeof TOOL_CONTENT_REFERENCE_FACT_DEFINITIONS[number];

/** Writer-facing type of the reference-capable stored versions. Producers
 *  record these through the session write gate; the type stays out of
 *  SessionRuntimeFact so projection consumers keep an inline-only vocabulary. */
export type ToolContentReferenceFact = ToolContentReferenceFactDefinition extends infer D
  ? D extends RuntimeFactDefinition
    ? {
        readonly type: D["type"];
        readonly version: D["version"];
        readonly actor: D["actor"];
        readonly payload: D["payload"]["Type"];
      }
    : never
  : never;

const ToolResultAcknowledged = defineRuntimeFact({
  type: "tool.result.acknowledged",
  version: 1,
  actor: "provider",
  payload: Schema.Struct({
    toolUseId: Schema.String,
    modelRequestId: Schema.optionalKey(Schema.String),
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
});

const ToolValidationFailed = defineRuntimeFact({
  type: "tool.validation.failed",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({
    toolUseId: Schema.String,
    toolName: Schema.String,
    input: UnknownRecordSchema,
    inputBytes: NonNegativeInt,
    inputSha256: Schema.String,
    inputPreview: Schema.String,
    executionMode: ToolExecutionModeSchema,
    traceKind: ToolTraceKindSchema,
    childHasOwnViewport: Schema.Boolean,
    reason: Schema.String,
    modelRequestId: Schema.optionalKey(Schema.String),
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
});

const ModelContextMeasured = defineRuntimeFact({
  type: "model.context.measured",
  version: 1,
  actor: "provider",
  payload: Schema.Struct({
    promptTokens: Schema.Number,
    contextWindow: Schema.Number,
    // The context size of the next automatic reset, 0 when none can run. A
    // fact from before 2026-11-10 or from a writer outside the agent loop
    // states none, and a reader then falls back to the configured count.
    compactionTriggerTokens: Schema.optionalKey(Schema.Number),
    parentToolUseId: Schema.optionalKey(Schema.String),
  }),
});

const UsageMeasuredStreamFields = {
  parentToolUseId: Schema.optionalKey(Schema.String),
  budgetStreamId: Schema.NonEmptyString,
  // Absent for a request of the conversation itself, and on every record through v0.1.7, which stated no purpose.
  requestPurpose: Schema.optionalKey(RequestPurposeSchema),
} as const;

/** The settled entry of one provider attempt. */
const ModelUsageMeasured = defineRuntimeFact({
  type: "model.usage.measured",
  version: 6,
  actor: "provider",
  payload: Schema.Union([
    Schema.Struct({ ...MeasuredUsageEntrySchema.fields, ...UsageMeasuredStreamFields }),
    Schema.Struct({ ...UnmeasuredUsageEntrySchema.fields, ...UsageMeasuredStreamFields }),
  ]),
});

const BudgetProcessStarted = defineRuntimeFact({
  type: "budget.process.started",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({ stepIndex: Schema.optionalKey(Schema.Number) }),
});

const BudgetInvocationRecorded = defineRuntimeFact({
  type: "budget.invocation.recorded",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({ count: PositiveInt }),
});

const SessionDurationRecorded = defineRuntimeFact({
  type: "session.duration.recorded",
  version: 1,
  actor: "flywheel",
  payload: Schema.Struct({ accumulatedActiveMs: NonNegativeInt }),
});

const AgentRateLimitObserved = defineRuntimeFact({
  type: "agent.rate_limit.observed",
  version: 1,
  actor: "provider",
  payload: Schema.Struct({
    status: Schema.optionalKey(Schema.String),
    rateLimitType: Schema.optionalKey(Schema.String),
    utilization: Schema.optionalKey(Schema.Number),
    surpassedThreshold: Schema.optionalKey(Schema.Number),
    resetsAt: Schema.optionalKey(Schema.Number),
    isUsingOverage: Schema.optionalKey(Schema.Boolean),
  }),
});

const GenericDataFactPayload = Schema.Struct({ data: UnknownRecordSchema });

const BackgroundCommandFields = {
  toolUseId: Schema.NonEmptyString,
  processId: Schema.NonEmptyString,
  description: Schema.String,
  /** The summary its agent wrote for the command, which titles its row in
   *  the background list (PI-INTERACTION-198). A record written before
   *  summaries existed has no key and its row is titled by the command, so it
   *  needs no conversion. */
  summary: Schema.optionalKey(Schema.String),
  startedAtMs: NonNegativeInt,
  modelRequestId: Schema.optionalKey(Schema.String),
  parentToolUseId: Schema.optionalKey(Schema.String),
  /** Set for a watch (ARCH-TOOLS-059). A record written before watches
   *  existed has no key and reads as an ordinary command, so it needs no
   *  conversion. */
  watch: Schema.optionalKey(Schema.Literal(true)),
  /** Set while a script that crossed a planned replacement waits for the
   *  command. The background list then shows neither the command nor the
   *  script (ARCH-TOOLS-080). A record written before
   *  scripts crossed one has no key and is listed, so it needs no conversion. */
  awaited: Schema.optionalKey(Schema.Literal(true)),
};

/** One background execution of a session, as the registry records it:
 *  `running` from when its registry tracks it, and `settled` with its
 *  outcome once it ends. `stopped` is a person's Stop and `cancelled` an
 *  agent's. A `settledAtMs` equal to `startedAtMs` states that no one saw the
 *  end, as for a script whose process crashed: the time of the report would
 *  count the time that nothing ran. One row remains for each command
 *  (`replace-latest-keyed` on the tool use id), and it carries no command
 *  output. */
export const BackgroundCommandRecordSchema = Schema.Union([
  Schema.Struct({
    ...BackgroundCommandFields,
    state: Schema.Literal("running"),
    /** Set for a command whose process ends with the runtime, so a crash of the
     *  runtime ended it. A command of a cloud machine survives a crash
     *  (ARCH-TOOLS-095) and has no key. A record written before the key existed
     *  does not tell the two apart, so no crash report names its command and it
     *  needs no conversion. */
    owner: Schema.optionalKey(Schema.Literal("host")),
  }),
  Schema.Struct({
    ...BackgroundCommandFields,
    state: Schema.Literal("settled"),
    status: Schema.Literals(["completed", "failed", "stopped", "cancelled"]),
    exitCode: Schema.optionalKey(Schema.Int),
    settledAtMs: NonNegativeInt,
  }),
]);
export type BackgroundCommandRecord = typeof BackgroundCommandRecordSchema.Type;
type RunningCommandRecord = Extract<BackgroundCommandRecord, { state: "running" }>;
type SettledCommandRecord = Extract<BackgroundCommandRecord, { state: "settled" }>;

/** The record of running work that ended where no one saw the end. */
export function unseenEnd({ owner: _owner, ...record }: RunningCommandRecord): SettledCommandRecord {
  return { ...record, state: "settled", status: "failed", settledAtMs: record.startedAtMs };
}

/** Whether someone saw the recorded end. The status and the times of an unseen end are no evidence, so a reader states
 *  only that the work ended (PI-INTERACTION-093). */
export function endWasSeen({ startedAtMs, settledAtMs, exitCode }: SettledCommandRecord): boolean {
  return settledAtMs !== startedAtMs || exitCode !== undefined;
}

/** The `endedAt` of the transcript row of ended work: zero, which is before every row and so gives no duration, for an
 *  end that no one saw. */
export function rowEndedAt(record: SettledCommandRecord): number {
  return endWasSeen(record) ? record.settledAtMs : 0;
}

const ToolBackgroundCommandRecorded = defineRuntimeFact({
  type: "tool.background_command.recorded",
  version: 1,
  actor: "flywheel",
  payload: BackgroundCommandRecordSchema,
});

const AgentErrorObserved = defineRuntimeFact({
  type: "agent.error.observed",
  version: 1,
  actor: "flywheel",
  payload: GenericDataFactPayload,
});

export const SESSION_RUNTIME_FACT_DEFINITIONS = [
  ModelTurnCompleted,
  ToolInputCompletedV2,
  ToolRuntimeInvocationRecordedV3,
  ToolResultRecordedV3,
  WorkflowToolResultCorrected,
  WorkflowToolResultResumed,
  ToolExecutionOutputRecordedV3,
  ToolBackgroundCommandRecorded,
  ToolResultAcknowledged,
  ToolValidationFailed,
  ModelContextMeasured,
  ModelUsageMeasured,
  BudgetProcessStarted,
  BudgetInvocationRecorded,
  AgentRateLimitObserved,
  AgentErrorObserved,
  SessionDurationRecorded,
] as const;

type SessionRuntimeFactDefinition = typeof SESSION_RUNTIME_FACT_DEFINITIONS[number];

export type SessionRuntimeFact = SessionRuntimeFactDefinition extends infer D
  ? D extends RuntimeFactDefinition
    ? {
        readonly type: D["type"];
        readonly version: D["version"];
        readonly actor: D["actor"];
        readonly payload: D["payload"]["Type"];
      }
    : never
  : never;

/** A runtime invocation as readers replay it. */
export type RecordedRuntimeInvocation = Extract<SessionRuntimeFact, { type: "tool.runtime_invocation.recorded" }>["payload"];

export type UsageMeasurement = Extract<SessionRuntimeFact, { type: "model.usage.measured" }>["payload"];
