import type { AccessProviderCandidate, AccessProviderCatalogProvenance } from "../../../infra/providers/llm/access/access-provider.js"
import { Schema } from "effect"
import { ProviderErrorDiagnosticSchema, type ProviderErrorDiagnostic } from "../../../infra/providers/llm/errors/provider-error-diagnostic.js"
import type { ModelSpeed } from "../../../infra/providers/llm/models/model-speed.js"
import type { RequestPurpose } from "../../../infra/providers/llm/usage/request-purpose.js"
import type { ProviderRequestOptions } from "../../../infra/providers/llm/access/provider-options.js"
import { StoredMessageReferenceSchema } from "../../../infra/substrate/session-content-schema.js"

/** The id of an interaction profile that a request is served with (`resolveModelInteractionProfile`). */
export type ModelInteractionProfileId = "default"

// Shared sub-schemas for the provider-request audit fact payloads
// (provider-request-audit-events.ts). The projection state
// (provider-request-audit-projection.ts) is a plain type over the same
// inferred shapes; these schemas are the single source of truth.

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown)
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))
const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
export const LowercaseSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const ProviderRequestIdentitySchema = Schema.Struct({
  providerSessionKey: NonEmptyString,
  conversationId: Schema.optionalKey(NonEmptyString),
})
export type ProviderRequestIdentity = typeof ProviderRequestIdentitySchema.Type

/** Provider cache-continuity stream. A provider reset starts a new stream even
 * when the durable conversation remains the same. */
export function providerRequestStreamKey(identity: ProviderRequestIdentity): string {
  return `provider-session:${identity.providerSessionKey}`
}

/** The scope whose requests store equal prompt and tool bodies once (ARCH-CONTEXT-004): the durable conversation, or the
 *  aggregate that holds the records of one-shot requests without one. A hash names a body only within it. */
export function providerRequestBodyScope(identity: ProviderRequestIdentity, aggregateId: string): string {
  return identity.conversationId === undefined ? aggregateId : `conversation:${identity.conversationId}`
}

/** The speed that a provider served a request at. */
export const ProviderRequestServedSpeedSchema = Schema.Literals(["fast", "standard"])
export type ProviderRequestServedSpeed = typeof ProviderRequestServedSpeedSchema.Type

// `speed` stays readable for the requests recorded through v0.1.7. Current requests state it beside their options.
const AuditOpenAIOptionsSchema = Schema.Struct({
  parallel_tool_calls: Schema.optionalKey(Schema.Boolean), text_verbosity: Schema.optionalKey(Schema.String),
  reasoning_summary: Schema.optionalKey(Schema.String), speed: Schema.optionalKey(Schema.String), service_tier: Schema.optionalKey(Schema.String),
})
const AuditAnthropicOptionsSchema = Schema.Struct({ thinking_display: Schema.optionalKey(Schema.String), speed: Schema.optionalKey(Schema.String) })
const AuditGoogleOptionsSchema = Schema.Struct({
  temperature: Schema.optionalKey(Schema.Number),
  thinking_budgets: Schema.optionalKey(Schema.Struct({ low: Schema.optionalKey(Schema.Number), medium: Schema.optionalKey(Schema.Number), high: Schema.optionalKey(Schema.Number) })),
})
const AuditOpenRouterOptionsSchema = Schema.Struct({
  allow_fallbacks: Schema.optionalKey(Schema.Boolean), require_parameters: Schema.optionalKey(Schema.Boolean), zdr: Schema.optionalKey(Schema.Boolean),
  enforce_distillable_text: Schema.optionalKey(Schema.Boolean), data_collection: Schema.optionalKey(Schema.String),
  order: Schema.optionalKey(Schema.Array(Schema.String)), only: Schema.optionalKey(Schema.Array(Schema.String)),
  ignore: Schema.optionalKey(Schema.Array(Schema.String)), quantizations: Schema.optionalKey(Schema.Array(Schema.String)),
  sort: Schema.optionalKey(Schema.Unknown), max_price: Schema.optionalKey(Schema.Unknown),
  preferred_min_throughput: Schema.optionalKey(Schema.Unknown), preferred_max_latency: Schema.optionalKey(Schema.Unknown),
})
export const ProviderRequestAuditOptionsSchema = Schema.Struct({
  openai: Schema.optionalKey(AuditOpenAIOptionsSchema), anthropic: Schema.optionalKey(AuditAnthropicOptionsSchema),
  google: Schema.optionalKey(AuditGoogleOptionsSchema), openrouter: Schema.optionalKey(AuditOpenRouterOptionsSchema),
})
export type ProviderRequestAuditOptions = typeof ProviderRequestAuditOptionsSchema.Type

function omitUndefined(values: { [key: string]: unknown }): { [key: string]: unknown } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
}
/** Selects behavior-relevant provider controls for durable audit evidence.
 * Arbitrary extension bodies and provider user identifiers never cross this boundary. */
export function providerRequestAuditOptions(options: ProviderRequestOptions | undefined): ProviderRequestAuditOptions | undefined {
  if (!options) return undefined
  return Schema.decodeUnknownSync(ProviderRequestAuditOptionsSchema, { onExcessProperty: "error" })({
    ...(options.openai ? { openai: omitUndefined({ parallel_tool_calls: options.openai.parallel_tool_calls, text_verbosity: options.openai.text_verbosity, reasoning_summary: options.openai.reasoning_summary, service_tier: options.openai.service_tier }) } : {}),
    ...(options.anthropic ? { anthropic: omitUndefined({ thinking_display: options.anthropic.thinking_display }) } : {}),
    ...(options.google ? { google: omitUndefined({ temperature: options.google.temperature, thinking_budgets: options.google.thinking_budgets }) } : {}),
    ...(options.openrouter ? { openrouter: omitUndefined({ ...options.openrouter }) } : {}),
  })
}

/** A tool with the presentation that the serving route gave it. */
export const ProviderRequestToolSchema = Schema.Struct({
  name: NonEmptyString,
  registrationId: NonEmptyString,
  executableId: NonEmptyString,
  description: Schema.String,
  input_schema: UnknownRecordSchema,
  kind: Schema.Literals(["function", "custom"]),
  inputFormatSha256: LowercaseSha256,
})

export const ProviderRequestOmittedToolSchema = Schema.Struct({
  name: Schema.String,
  reason: Schema.String,
})

export const ProviderRequestOutcomeSchema = Schema.Union([
  Schema.Literal("ok"),
  Schema.Literal("aborted"),
  Schema.Literal("context_overflow"),
  Schema.Literal("output_overflow"),
  Schema.Literal("stream_error"),
  Schema.Literal("fatal_error"),
])

const ProviderStreamInterDeltaSummarySchema = Schema.Struct({
  count: NonNegativeInt,
  meanMs: NonNegativeNumber,
  p50Ms: NonNegativeNumber,
  p90Ms: NonNegativeNumber,
  p99Ms: NonNegativeNumber,
  maxMs: NonNegativeNumber,
  ge1s: NonNegativeInt,
  ge2s: NonNegativeInt,
  ge5s: NonNegativeInt,
  ge10s: NonNegativeInt,
})

const GenerationMeasurementSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("recorded"),
    basis: Schema.Literal("O200kBase"),
    outputTokens: NonNegativeInt,
    durationMs: NonNegativeNumber,
    measuredBlocks: NonNegativeInt,
    excludedBlocks: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.Literal("tokenizer-preparation-failed"),
  }),
])
export type GenerationMeasurement = typeof GenerationMeasurementSchema.Type

export const ProviderStreamSummarySchema = Schema.Struct({
  requestId: Schema.String,
  identity: ProviderRequestIdentitySchema,
  turn: PositiveInt,
  rawEventCount: NonNegativeInt,
  startedAt: Schema.optionalKey(Schema.Number),
  completedAt: Schema.optionalKey(Schema.Number),
  durationMs: Schema.optionalKey(NonNegativeNumber),
  outcome: Schema.optionalKey(ProviderRequestOutcomeSchema),
  lastEventKind: Schema.optionalKey(Schema.String),
  countsBySource: Schema.Record(Schema.String, NonNegativeInt),
  countsByKind: Schema.Record(Schema.String, NonNegativeInt),
  firstVisibleDeltaMs: Schema.optionalKey(NonNegativeNumber),
  /** Peak main-thread event-loop lag observed during the stream. Attributes a
   *  silent stream to loop starvation vs the wire in events:search. */
  loopLagMs: Schema.optionalKey(NonNegativeNumber),
  interDelta: ProviderStreamInterDeltaSummarySchema,
  watchdog: Schema.Struct({
    thinkingStallCount: NonNegativeInt,
    maxStallMs: Schema.optionalKey(NonNegativeNumber),
  }),
  recovery: Schema.Struct({
    streamRetryCount: NonNegativeInt,
    reasoningDisabledRetryCount: NonNegativeInt,
  }),
  bigGapTransitions: Schema.Array(Schema.Struct({
    transition: Schema.String,
    count: NonNegativeInt,
  })),
  generation: GenerationMeasurementSchema,
})

/** What the audit of an image request states of its content. */
export const ImageRequestAuditSchema = Schema.Struct({
  /** The requested pixel size. Absent when the service chose it. */
  size: Schema.optionalKey(Schema.Struct({ width: PositiveInt, height: PositiveInt })),
  /** The reference pictures in the order sent. */
  references: Schema.Array(Schema.Struct({ bytes: PositiveInt, sha256: LowercaseSha256 })),
})
type ImageRequestAudit = typeof ImageRequestAuditSchema.Type

export const ProviderRequestErrorSchema = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  diagnostic: Schema.optionalKey(ProviderErrorDiagnosticSchema),
})

// Tier-1 tree pointer: where in the durable conversation tree this request's
// messages live. The reconstruction helper folds the tree up to `leafEntryId`
// to recover the exact model-visible history (historical-fold), so message
// bytes are never copied into the audit fact. A request that no conversation
// holds omits it and records `PromptMessagePart`s instead.
interface ProviderRequestTreePointer {
  readonly conversationId: string
  readonly leafEntryId: string | null
}

// Historical requests hashed the masked prompt. Only reconstruction needs the recorded decisions.
export const PromptStaleMaskingSchema = Schema.Struct({
  cutoffIndex: NonNegativeInt,
  zone: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1), Schema.isLessThanOrEqualTo(2))),
  masksApplied: PositiveInt,
  bytesSaved: NonNegativeInt,
  maskedToolUseIds: Schema.Array(Schema.String),
  // Older records predate argument masking.
  maskedToolUseInputIds: Schema.optionalKey(Schema.Array(Schema.String)),
})
export const PromptToolHistoryProjectionSchema = Schema.Struct({
  loweredToolUseIds: Schema.Array(Schema.String),
})
// What the shared lowering of provider history (agent-runtime/llm/provider-history.ts) withheld from this request's
// messages: request framing that the serving route does not read, thinking whose prefix the provider rejected, and deliberation that another access provider,
// API, or model produced, or that a route which reads history as text cannot replay (`foreign-deliberation` names both). `at` is the index of the message in the request's messages before the lowering, `block`
// the index of the content block that the edit changes, absent when the edit leaves out the whole message.
// `promptSha256` covers the lowered messages; reconstruction replays the edits after the tool-history projection.
export const PromptHistoryLoweringSchema = Schema.Struct({
  edits: Schema.Array(Schema.Struct({
    at: NonNegativeInt,
    block: Schema.optionalKey(NonNegativeInt),
    reason: Schema.Literals(["claude-framing", "model-framing", "agent-host-framing", "foreign-deliberation", "thinking-prefix-mismatch", "progress-as-text", "foreign-thought-signature", "image-limit"]),
  })),
})

const PromptMessageRangeFields = { start: NonNegativeInt, count: PositiveInt }
/** Where a request that no conversation holds keeps a part of its history (ARCH-CONTEXT-007). The parts are in the
 *  order of the history, before the tool-history projection and the lowering. A part is one message that the store
 *  keeps by content, or a range of the messages that a conversation entry or an earlier request rebuilds to.
 *  `context-only` names the projection that the request read its conversation range through. */
export const PromptMessagePartSchema = Schema.Union([
  StoredMessageReferenceSchema,
  Schema.Struct({
    type: Schema.Literal("conversation_messages"), conversationId: NonEmptyString, leafEntryId: NonEmptyString,
    projection: Schema.optionalKey(Schema.Literal("context-only")), ...PromptMessageRangeFields,
  }),
  Schema.Struct({ type: Schema.Literal("request_messages"), requestId: NonEmptyString, ...PromptMessageRangeFields }),
])
export type PromptMessagePart = typeof PromptMessagePartSchema.Type

export type ProviderRequestAuditTool = typeof ProviderRequestToolSchema.Type
export type ProviderRequestAuditOmittedTool = typeof ProviderRequestOmittedToolSchema.Type
export type ProviderRequestOutcome = typeof ProviderRequestOutcomeSchema.Type
export type PromptStaleMasking = typeof PromptStaleMaskingSchema.Type
export type PromptToolHistoryProjection = typeof PromptToolHistoryProjectionSchema.Type
export type PromptHistoryLowering = typeof PromptHistoryLoweringSchema.Type

type ProviderStreamTelemetrySource = "provider" | "normalized" | "watchdog" | "request"
export type ProviderStreamSummary = typeof ProviderStreamSummarySchema.Type

/** One part that a transport between Flywheel's adapter and the service, such as an agent engine, added to a request
 *  beyond the request that the audit records. It names the part and never holds its content. */
const ProviderTransportAdditionSchema = Schema.Struct({
  /** Where the part stands: a system block, a message, a body field, or a header. */
  part: Schema.Literals(["system", "message", "body", "header"]),
  /** What the part is, in the transport's terms, such as `billing` or `reminder:environment`. */
  kind: NonEmptyString,
  /** The index of the system block, or of the recorded request's message that the part goes with. */
  at: Schema.optionalKey(NonNegativeInt),
  /** A short value that is no content, such as an effort level or a header's exact value. */
  value: Schema.optionalKey(Schema.String),
})

/** A model request that the transport sent by itself, which Flywheel did not admit. A field that the transport did
 *  not state is absent and reads as not recorded. */
const ProviderTransportHiddenRequestSchema = Schema.Struct({
  /** How the transport showed the request, and its own name for the code path that sent it. */
  source: NonEmptyString,
  /** The HTTP status of the request's answer. */
  status: Schema.optionalKey(Schema.Int),
  /** The input tokens that the request's answer stated. */
  inputTokens: Schema.optionalKey(NonNegativeInt),
})

/**
 * What a transport added to one request (ARCH-CONTEXT-008): the request that the audit records is the one that Flywheel
 * prepared, and the transport sent it with these additions. `hiddenRequests` are the requests that the transport sent
 * by itself since its previous record, so a person sees partial accounting as partial. `notRecorded` names each
 * addition that the transport makes but does not state, such as a count that its output does not show.
 */
export const ProviderTransportContextSchema = Schema.Struct({
  /** The transport that added them, such as `claude-engine`. */
  identity: NonEmptyString,
  additions: Schema.Array(ProviderTransportAdditionSchema),
  hiddenRequests: Schema.Array(ProviderTransportHiddenRequestSchema),
  notRecorded: Schema.Array(NonEmptyString),
})
export type ProviderTransportContext = typeof ProviderTransportContextSchema.Type
export type ProviderTransportAddition = typeof ProviderTransportAdditionSchema.Type
export type ProviderTransportHiddenRequest = typeof ProviderTransportHiddenRequestSchema.Type

export interface ProviderRequestAuditRequestInput {
  /** Bound by the prompt hash, not a second copy of the labels in stored history. */
  personMessageNumbering?: "standing" | "ordinary"
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
  promptKind: string
  requestPurpose?: RequestPurpose
  systemPrompt: string
  messages: ReadonlyArray<unknown>
  messageCount: number
  estimatedContextTokens: number
  attemptStaticTokens: number
  /** What counted the tokens above: a local tokenizer (`local:<encoding>`) or the character estimate
   *  (`heuristic:<model family>`). */
  tokenizer?: string
  contextWindow: number
  tools: ReadonlyArray<ProviderRequestAuditTool>
  omittedTools: ReadonlyArray<ProviderRequestAuditOmittedTool>
  interactionProfileId: ModelInteractionProfileId
  model: string
  /** The model id that the serving route sends to the provider. */
  wireModelId?: string
  accessProvider: string
  accessProviderCandidate?: AccessProviderCandidate
  catalogProvenance?: AccessProviderCatalogProvenance
  modelFamily: string
  reasoningEffort?: string
  cacheRetention?: string
  cacheKey?: string
  providerOptions?: ProviderRequestAuditOptions
  speed?: ModelSpeed
  parentToolUseId?: string
  /** Durable conversation-tree leaf the assembled messages came from. Absent
   *  for a request that no conversation holds. */
  treeLeafEntryId?: string | null
  /** Where the messages of a request that no conversation holds are kept. */
  messageParts?: readonly PromptMessagePart[]
  toolHistoryProjection?: PromptToolHistoryProjection
  historyLowering?: PromptHistoryLowering
}

export interface ImageRequestAuditInput extends ImageRequestAudit {
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
  model: string
  modelFamily: string
  accessProvider: string
  accessProviderCandidate: AccessProviderCandidate
}

export interface ProviderRequestAuditResponseInput {
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
  outcome: ProviderRequestOutcome
  durationMs: number
  stopReason?: string
  responseId?: string
  error?: {
    tag: string
    message: string
    diagnostic?: ProviderErrorDiagnostic
  }
  transportContext?: ProviderTransportContext
  servedSpeed?: ProviderRequestServedSpeed
}

export interface ProviderStreamTelemetryStartedInput {
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
}

export interface ProviderStreamTelemetryEventInput {
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
  sequence: number
  source: ProviderStreamTelemetrySource
  kind: string
  elapsedMs: number
  sincePreviousMs: number
  metadata: StringMap<unknown>
}

/** The one diagnostic record of a provider request. It carries no identity:
 *  `requestId` joins it to the durable request facts. */
export interface ProviderStreamTelemetryCompletedInput {
  requestId: string
  turn: number
  durationMs: number
  eventCount: number
  outcome: ProviderRequestOutcome
  lastEventKind?: string
  /** Watchdog thinking stalls the stream went through. */
  stallCount: number
}

// Tier-1 Ref: the small, always-stored handle to a provider request. The
// projection ALWAYS returns this shape; it never reconstructs message bytes.
// Heavy bulk (messages, system prompt, tool surface) is referenced by the tree
// pointer plus content hashes and recovered on demand by the reconstruction
// helper, which verifies the result against `promptSha256`.
export interface ProviderRequestAuditEntry {
  requestId: string
  identity: ProviderRequestIdentity
  turn: number
  /** Time the durable request intent was committed, before provider I/O. */
  preparedAt?: number
  /** Time provider I/O was observed to begin. Absent means dispatch is ambiguous or did not occur. */
  dispatchedAt?: number
  /** A request is prepared until dispatch evidence follows. */
  dispatchState?: "prepared" | "dispatched"
  /** Terminal evidence is absent after a crash or failed terminal write. */
  completionState?: "unknown" | "terminal"
  /** Dispatch time retained for chronology consumers. */
  requestedAt?: number
  respondedAt?: number
  prompt?: {
    promptKind: string
    requestPurpose?: RequestPurpose
    messageCount: number
    estimatedContextTokens: number
    /** Exact static cost of the final attempt prompt and provider definitions. */
    attemptStaticTokens: number
    /** What counted the tokens above. Absent when the record does not state it. */
    tokenizer?: string
    contextWindow: number
    promptSha256: string
    systemPromptHash: string
    toolSurfaceHash: string
    /** Absent for a request that no conversation holds. */
    treePointer?: ProviderRequestTreePointer
    /** Present instead of a tree pointer. A request with neither recorded no messages. */
    messageParts?: readonly PromptMessagePart[]
    parentToolUseId?: string
    staleMasking?: PromptStaleMasking
    toolHistoryProjection?: PromptToolHistoryProjection
    historyLowering?: PromptHistoryLowering
  }
  /** Present exactly for a request to an image model, which has no prompt, tool surface, or stream. */
  image?: ImageRequestAudit
  toolSurface?: {
    readonly tools: readonly ProviderRequestAuditTool[]
    readonly omittedTools: readonly ProviderRequestAuditOmittedTool[]
  }
  request?: {
    model: string
    /** The model id that the serving route sent. Absent when the record does not state it. */
    wireModelId?: string
    accessProvider: string
    modelFamily: string
    accessProviderCandidate?: AccessProviderCandidate
    catalogProvenance?: AccessProviderCatalogProvenance
    /** The id as recorded; a profile that an earlier build served keeps its own id. */
    interactionProfileId?: string
    reasoningEffort?: string
    cacheRetention?: string
    cacheKey?: string
    providerOptions?: unknown
    speed?: ModelSpeed
  }
  response?: {
    outcome: ProviderRequestOutcome
    durationMs: number
    stopReason?: string
    responseId?: string
    error?: {
      tag: string
      message: string
      diagnostic?: ProviderErrorDiagnostic
    }
    /** What a transport added to the request. Absent for a direct request. */
    transportContext?: ProviderTransportContext
    servedSpeed?: ProviderRequestServedSpeed
  }
  usage?: {
    recordedAt?: number
    workflowAttemptId?: string
    parentToolUseId?: string
    /** How complete the provider's report was. An unmeasured request has null tokens; a detail the provider did not
     *  report is null. */
    coverage: "complete" | "partial" | "unmeasured"
    inputTokens: number | null
    outputTokens: number | null
    cacheReadInputTokens: number | null
    cacheCreationInputTokens: number | null
    reasoningTokens: number | null
    promptTokens: number | null
    attemptId: string
  }
  stream?: ProviderStreamSummary
}
interface StringMap<T> { [key: string]: T }
