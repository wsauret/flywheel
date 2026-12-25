import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { ImageRequestAuditSchema, ProviderRequestErrorSchema, ProviderRequestIdentitySchema, ProviderRequestOmittedToolSchema, ProviderRequestOutcomeSchema, LowercaseSha256, ProviderRequestToolSchema, ProviderStreamSummarySchema, PromptMessagePartSchema, PromptStaleMaskingSchema, PromptToolHistoryProjectionSchema, PromptHistoryLoweringSchema, ProviderRequestAuditOptionsSchema, ProviderRequestServedSpeedSchema, ProviderTransportContextSchema } from "./provider-request-audit-types.js"
import { RequestPurposeSchema } from "../../../infra/providers/llm/usage/request-purpose.js"
import { ModelSpeedSchema } from "../../../infra/providers/llm/models/model-speed.js"
import { AccessProviderCandidateSchema, AccessProviderCatalogProvenanceSchema } from "../../../infra/providers/llm/access/access-provider.js"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))
const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

// Tier-1 Ref fact. Always stores the hashes, sha, token counts, and tree
// pointer. The `systemPrompt` body is present ONLY the first time a given
// `systemPromptHash` is seen within a conversation; later identical prompts
// carry the hash alone (within-conversation dedup). A request that no
// conversation holds omits `treeLeafEntryId` and states `messageParts`.
const PromptAssembledSchema = defineFact({
  type: "prompt.assembled", version: 5, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    promptKind: NonEmptyString,
    // Absent for a request of the conversation itself. Records through v0.1.7 state `compaction` and no other purpose, so
    // the title and review requests of that release have none.
    requestPurpose: Schema.optionalKey(RequestPurposeSchema),
    systemPromptHash: LowercaseSha256, systemPrompt: Schema.optionalKey(Schema.String),
    toolSurfaceHash: LowercaseSha256, promptSha256: LowercaseSha256, messageCount: NonNegativeInt,
    estimatedContextTokens: NonNegativeNumber, attemptStaticTokens: NonNegativeNumber,
    // The tokenizer or the character estimate that counted those tokens. Absent on requests recorded through v0.1.7.
    tokenizer: Schema.optionalKey(NonEmptyString),
    contextWindow: PositiveInt, treeLeafEntryId: Schema.optionalKey(Schema.NullOr(NonEmptyString)),
    // Absent on requests recorded through v0.1.7, whose messages are then unavailable.
    messageParts: Schema.optionalKey(Schema.Array(PromptMessagePartSchema)),
    parentToolUseId: Schema.optionalKey(NonEmptyString), staleMasking: Schema.optionalKey(PromptStaleMaskingSchema),
    toolHistoryProjection: Schema.optionalKey(PromptToolHistoryProjectionSchema),
    // Absent on requests recorded before 2026-10-27 and on requests whose lowering withheld nothing.
    historyLowering: Schema.optionalKey(PromptHistoryLoweringSchema),
    requestContext: Schema.optionalKey(NonEmptyString),
    // Requests recorded through v0.1.3 hold it. Nothing reads it, but the strict decode refuses an undeclared field.
    contextApplicationId: Schema.optionalKey(NonEmptyString),
  }),
})
// Tool surface fact. Emitted ONLY the first time a `toolSurfaceHash` is seen
// within a conversation, carrying the full body. Later identical surfaces emit
// nothing; the request's `prompt.assembled.toolSurfaceHash` references this
// stored body (within-conversation dedup).
const ToolSurfaceSelectedSchema = defineFact({
  type: "tool_surface.selected", version: 5, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    toolSurfaceHash: LowercaseSha256, tools: Schema.Array(ProviderRequestToolSchema),
    omittedTools: Schema.Array(ProviderRequestOmittedToolSchema),
  }),
})
const ModelRequestedSchema = defineFact({
  type: "model.requested", version: 6, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    model: NonEmptyString,
    // The model id that the serving route sent. Absent on requests recorded through v0.1.7.
    wireModelId: Schema.optionalKey(NonEmptyString),
    accessProvider: NonEmptyString, accessProviderCandidate: Schema.optionalKey(AccessProviderCandidateSchema),
    catalogProvenance: Schema.optionalKey(AccessProviderCatalogProvenanceSchema), modelFamily: NonEmptyString,
    interactionProfileId: NonEmptyString,
    reasoningEffort: Schema.optionalKey(Schema.String), cacheRetention: Schema.optionalKey(Schema.String),
    cacheKey: Schema.optionalKey(Schema.String), providerOptions: Schema.optionalKey(ProviderRequestAuditOptionsSchema),
    // The speed that the request's selection asked for. Absent for standard speed. Requests recorded through v0.1.7
    // state it inside `providerOptions`.
    speed: Schema.optionalKey(ModelSpeedSchema),
  }),
})
// A request to an image model. It has no system prompt, tool surface, or stream, so it opens with its own fact instead
// of `prompt.assembled` and `model.requested`; the dispatch, response, and usage facts are those of every request. It
// names what was sent by size and hash, never the prompt, a file path, or picture bytes.
const ModelImageRequestedSchema = defineFact({
  type: "model.image.requested", version: 1, actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    model: NonEmptyString, modelFamily: NonEmptyString, accessProvider: NonEmptyString,
    accessProviderCandidate: AccessProviderCandidateSchema, ...ImageRequestAuditSchema.fields,
  }),
})
const ModelRequestDispatchedSchema = defineFact({
  type: "model.request.dispatched", version: 2, actor: Schema.Literal("provider"),
  payload: Schema.Struct({ requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt }),
})
const ModelResponseReceivedSchema = defineFact({
  type: "model.response_received", version: 3, actor: Schema.Literal("provider"),
  payload: Schema.Struct({
    requestId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    outcome: ProviderRequestOutcomeSchema, durationMs: NonNegativeNumber,
    stopReason: Schema.optionalKey(Schema.String), responseId: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(ProviderRequestErrorSchema), transportContext: Schema.optionalKey(ProviderTransportContextSchema),
    // The speed that the provider served. Present only when the request asked for Fast and the provider reported usage.
    servedSpeed: Schema.optionalKey(ProviderRequestServedSpeedSchema),
  }),
})
// `coverage` states how complete the provider's report was. An unmeasured
// attempt has null tokens, an unreported detail is null, and `promptTokens` is
// null when any of its parts is.
const NullableTokens = Schema.NullOr(NonNegativeInt)
const ModelUsageRecordedSchema = defineFact({
  type: "model.usage.recorded", version: 5, actor: Schema.Literal("provider"),
  payload: Schema.Struct({
    requestId: NonEmptyString, attemptId: NonEmptyString, identity: ProviderRequestIdentitySchema, turn: PositiveInt,
    workflowAttemptId: Schema.optionalKey(NonEmptyString), parentToolUseId: Schema.optionalKey(NonEmptyString),
    coverage: Schema.Literals(["complete", "partial", "unmeasured"]),
    inputTokens: NullableTokens, outputTokens: NullableTokens, cacheReadInputTokens: NullableTokens,
    cacheCreationInputTokens: NullableTokens, reasoningTokens: NullableTokens, promptTokens: NullableTokens,
  }),
})
const ModelStreamSummaryRecordedSchema = defineFact({
  type: "model.stream.summary.recorded", version: 3, actor: Schema.Literal("flywheel"), payload: ProviderStreamSummarySchema,
})

export const PROVIDER_REQUEST_DIAGNOSTIC_TYPES = [
  "model.stream.started",
  "model.stream.event_observed",
  "model.stream.completed",
] as const

export const ProviderRequestAuditFactSchemas = [
  PromptAssembledSchema,
  ToolSurfaceSelectedSchema,
  ModelRequestedSchema,
  ModelImageRequestedSchema,
  ModelRequestDispatchedSchema,
  ModelResponseReceivedSchema,
  ModelUsageRecordedSchema,
  ModelStreamSummaryRecordedSchema,
] as const

const ProviderRequestAuditFactSchema = Schema.Union(ProviderRequestAuditFactSchemas)

export type ProviderRequestAuditFact = typeof ProviderRequestAuditFactSchema.Type

/** The strict decode. Writers gate every fact bound for the store on it. */
export function parseProviderRequestAuditFact(value: unknown): ProviderRequestAuditFact {
  return Schema.decodeUnknownSync(ProviderRequestAuditFactSchema, { onExcessProperty: "error" })(value)
}
