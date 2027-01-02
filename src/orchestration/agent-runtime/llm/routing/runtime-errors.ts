import { Schema } from "effect"
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { InvariantViolation } from "../../../../infra/guards/invariant.js"
import { AccessProviderIdSchema } from "../../../../infra/providers/llm/access/access-provider.js"
import type { ProviderErrorCopy, ProviderRecovery } from "../../../../infra/providers/llm/errors/provider-error-copy.js"
import { RefusedPartKindSchema } from "../../../../infra/providers/llm/content-substitution.js"
import { AllCandidatesExhaustedError, ContentFilteredError, ContentRefusedError, ContextLengthExceededError, LlmStreamError, OutputLengthExceededError, QuotaCoordinationError, StreamIdleTimeoutError } from "../errors.js"
import { classifyProviderFailure, ProviderAttemptFailure, providerRecovery, type ProviderFailure } from "../stream/provider-failure.js"
import { DegenerateRepetitionError } from "../stream/reasoning-repetition.js"
import { ThinkingStallError } from "../stream/thinking-stall.js"
import { HandoffCorrectionExhausted, WorkNotLanded } from "../../handoff-failures.js"

export class ContextOverflow extends Schema.TaggedError<ContextOverflow>()("ContextOverflow", {}) {}
export class OutputOverflow extends Schema.TaggedError<OutputOverflow>()("OutputOverflow", {}) {}
/** A provider request failed. `copy`, when present, is the presentation the
 *  failing attempt settled from facts the message does not carry, such as
 *  which provider refused its credential. `recovery` states whether a later
 *  run can send again or the failure needs a person. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", { message: Schema.String }) {
  readonly copy?: ProviderErrorCopy
  readonly recovery: ProviderRecovery

  constructor(input: { message: string; copy?: ProviderErrorCopy; recovery: ProviderRecovery }) {
    super({ message: input.message })
    this.copy = input.copy
    this.recovery = input.recovery
  }
}
/** No configured provider offers the model, so no provider was called. Apart
 *  from ApiError so that a caller can tell a wrong model id from a provider
 *  failure. With `login` missing, a provider refused its credential, and the
 *  message names the provider to reconnect. */
export class ModelUnavailable extends Schema.TaggedError<ModelUnavailable>()("ModelUnavailable", { message: Schema.String, missing: Schema.Literals(["provider", "offering", "access", "login"]) }) {}
class TransientDisconnect extends Schema.TaggedError<TransientDisconnect>()("TransientDisconnect", { message: Schema.String }) {}
const StallAttributionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("provider"), provider: AccessProviderIdSchema }),
  Schema.Struct({ kind: Schema.Literal("unattributed") }),
]);

export class StreamStalled extends Schema.TaggedError<StreamStalled>()("StreamStalled", {
  message: Schema.String,
  attribution: StallAttributionSchema,
}) {}
class ApiOverloaded extends Schema.TaggedError<ApiOverloaded>()("ApiOverloaded", { message: Schema.String }) {}
/** The provider refused the request because of conversation content. `message` is the audited provider failure text,
 *  `reason` the provider's own words, `part` the canonical tool result part it names, and
 *  `policy` the provider's code when it refused the content under its usage policy. */
class ContentRefused extends Schema.TaggedError<ContentRefused>()("ContentRefused", {
  message: Schema.String,
  reason: Schema.String,
  part: Schema.optionalKey(Schema.Struct({ toolUseId: Schema.String, partIndex: Schema.Int, kind: RefusedPartKindSchema })),
  policy: Schema.optionalKey(Schema.String),
}) {}
/** The provider's content filter stopped the response after the request was accepted. */
export class ContentFiltered extends Schema.TaggedError<ContentFiltered>()("ContentFiltered", { message: Schema.String }) {}
/** The run's `RequestCaller` refused the request, so it was not sent. */
export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", { message: Schema.String }) {}
export class AgentAborted extends Schema.TaggedError<AgentAborted>()("AgentAborted", {}) {}
export class ProviderAuditSettlementError extends Schema.TaggedError<ProviderAuditSettlementError>()("ProviderAuditSettlementError", { message: Schema.String }) {}

// Single authority for union membership: the type and the guard both derive from it.
const AGENT_RUNTIME_ERRORS = [
  ContextOverflow,
  OutputOverflow,
  ApiError,
  ModelUnavailable,
  AllCandidatesExhaustedError,
  TransientDisconnect,
  StreamStalled,
  ApiOverloaded,
  ContentRefused,
  ContentFiltered,
  RequestRefused,
  AgentAborted,
  ProviderAuditSettlementError,
  ThinkingStallError,
  DegenerateRepetitionError,
  QuotaCoordinationError,
] as const

export type AgentRuntimeError = InstanceType<(typeof AGENT_RUNTIME_ERRORS)[number]>

export function isAgentRuntimeError<Failure>(err: Failure): err is Failure & AgentRuntimeError {
  return AGENT_RUNTIME_ERRORS.some((member) => err instanceof member)
}

/** Whether the provider refused what the request or its response says, not the capacity to serve it: a block without a
 *  reason that outlasted every retry and route, or a content refusal. Another request of the conversation can succeed. */
export function isContentBlock(error: AgentRuntimeError): boolean {
  return error instanceof ContentRefused || error instanceof ContentFiltered
    || (error instanceof AllCandidatesExhaustedError && error.requestFault === "blocked")
}

/** An agent's execution environment is of no use any more, and `message` says why. It is no provider failure, and a run
 *  again would meet the same end, so the run rejects with it and the owner of the attempt reports it. */
export class EnvironmentUnavailable extends Error {
  override readonly name = "EnvironmentUnavailable"
}

/** The run rejects with local failures unchanged. Treating unreadable history or a failed handoff, landing or
 *  workspace as an api_error would blame the provider and could start the same run again. */
export function endsRunLocally(err: unknown): err is HandoffCorrectionExhausted | WorkNotLanded | EnvironmentUnavailable | (InvariantViolation & { kind: "schema-mismatch" }) {
  return err instanceof HandoffCorrectionExhausted || err instanceof WorkNotLanded || err instanceof EnvironmentUnavailable
    || (err instanceof InvariantViolation && err.kind === "schema-mismatch")
}

/** Explain a local failure without exposing the saved record or its schema. */
export function localFailureMessage(error: Error): string {
  return error instanceof InvariantViolation
    ? `Flywheel could not resume this turn because it could not read local history at record ${error.eventPosition}.`
    : error.message
}

/** Maps an error that crossed a provider request onto the typed runtime
 *  channel. A request's catch also sees what the caller's own turn work threw,
 *  so an error that `endsRunLocally` is rethrown and never advances failover.
 *
 *  `failure` is the normalized classification of the attempt that raised
 *  `err`, when the caller has one. It decides the recovery of an ApiError,
 *  because a classification of the raw outer error can miss the typed failure
 *  that normalization found in its cause chain. */
export function fromStreamError(err: unknown, failure: ProviderFailure = err instanceof ProviderAttemptFailure ? err.failure : classifyProviderFailure(err)): AgentRuntimeError {
  if (err instanceof PersistenceWriteRefused || endsRunLocally(err)) throw err
  // Our own tagged runtime errors resurface through provider catch blocks.
  if (isAgentRuntimeError(err)) return err
  if (err instanceof ContextLengthExceededError) return new ContextOverflow()
  if (err instanceof OutputLengthExceededError) return new OutputOverflow()
  if (err instanceof ContentFilteredError) return new ContentFiltered({ message: err.message })
  if (err instanceof ContentRefusedError) return new ContentRefused({ message: errorMessage(err.cause), reason: err.reason, ...(err.part === undefined ? {} : { part: err.part }), ...(err.policy === undefined ? {} : { policy: err.policy }) })
  if (err instanceof StreamIdleTimeoutError && err.phase === "idle") return new StreamStalled({ message: err.message, attribution: { kind: "unattributed" } })
  if (err instanceof LlmStreamError) {
    return err.kind === "overload"
      ? new ApiOverloaded({ message: err.message })
      : new TransientDisconnect({ message: err.message })
  }
  return new ApiError({ message: errorMessage(err), recovery: providerRecovery(failure) })
}
