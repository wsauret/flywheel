import { Schema } from "effect";
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js";
import type { QuotaExhaustionObservation } from "./routing/provider-availability-types.js";
import type { ProviderErrorCopy, ProviderRecovery, RequestFault } from "../../../infra/providers/llm/errors/provider-error-copy.js";
import type { ModelRefusal } from "../../../infra/providers/auth/provider-models/provider-model-catalog-store.js";
import type { RefusedPart } from "../../../infra/providers/llm/content-substitution.js";
import type { CapacityWaitReason } from "../../../infra/substrate/events/session-notice.js";

type RetryableErrorKind = "rate_limit" | "overload" | "transient" | "unknown";

export class ContextLengthExceededError extends Error {
  constructor(message = "Context length exceeded", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ContextLengthExceededError";
  }
}

/** The provider's content filter stopped the response. The request was accepted, so the content streamed before
 *  the stop stays, and the loop nudges the model to continue. It is not a refusal of the conversation content. */
export class ContentFilteredError extends Error {
  constructor(message = "Content filtered", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ContentFilteredError";
  }
}

export class OutputLengthExceededError extends Error {
  readonly truncatedContent: string;

  constructor(message = "Output length exceeded", truncatedContent = "", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OutputLengthExceededError";
    this.truncatedContent = truncatedContent;
  }
}

/** The account cannot pay for the request: quota, credit, or plan entitlement
 *  is exhausted. Terminal - only a plan or billing change clears it.
 *  `retryAfterMs` is the provider's stated wait when it refused the request's
 *  model on the account until a reset that lies past the in-place retries:
 *  that model alone is spent there, for that long. */
export class QuotaExhaustedError extends Error {
  readonly quotaObservation: QuotaExhaustionObservation | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(message = "Provider quota exhausted", options?: { cause?: unknown; quotaObservation?: QuotaExhaustionObservation; retryAfterMs?: number }) {
    super(message, options);
    this.name = "QuotaExhaustedError";
    this.quotaObservation = options?.quotaObservation;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/** The context window, in tokens, that every Anthropic account grants a model whose extended window it refuses. */
export const ANTHROPIC_STANDARD_CONTEXT_WINDOW = 200_000;

/** The account does not grant one model, or that model above a context window. It says nothing about the
 *  provider's health or the account's quota: the account's other models stay usable, so the request is never
 *  retried on this candidate and leaves no outage mark and no quota mark. The walk records the refusal for the
 *  account and tries the next candidate, which can be another account that grants the model. */
export class ModelAccessRefusedError extends Error {
  readonly refusal: ModelRefusal;

  constructor(message: string, refusal: ModelRefusal, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ModelAccessRefusedError";
    this.refusal = refusal;
  }
}

/** The candidate's route cannot run on this machine: a program that it needs is missing or unusable, such as a
 *  missing or too-old Claude CLI. No request reached the provider, so the provider's health and the account's quota
 *  are unknown, and a retry on this candidate meets the same machine. The walk tries the next candidate. */
export class RouteUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteUnavailableError";
  }
}

/** The texts Anthropic sends with a 429 when the account must buy usage
 *  credits for a long-context request ("Extra usage is required for long
 *  context requests", "Usage credits are required for long context
 *  requests"), and the Claude CLI's own form of them ("Usage credits required
 *  for 1M context"). The status alone reads as a rate limit. */
const EXTENDED_CONTEXT_REFUSAL_PATTERN = /(?:extra usage|usage credits) (?:is |are )?required for (?:long|1M) context/i;

/** The refusal of the extended window that `message` states, or undefined when it states none. */
export function extendedContextRefusal(message: string, options?: { cause?: unknown }): ModelAccessRefusedError | undefined {
  if (!EXTENDED_CONTEXT_REFUSAL_PATTERN.test(message)) return undefined;
  return new ModelAccessRefusedError(message, { kind: "extended-context", contextLimit: ANTHROPIC_STANDARD_CONTEXT_WINDOW }, options);
}

/** The error type with which Stencil Cloud, the OMP Pass service, refuses a model that the account's grant keeps to
 *  the service's own client. The account's key stays valid for its other models. */
export const CLIENT_RESTRICTED_GRANT = "grant_client_restricted";

/** The refusal of one model that a 403 states with `CLIENT_RESTRICTED_GRANT`, or undefined for any other answer. The
 *  Anthropic SDK states the error type only inside its message. */
export function clientRestrictedRefusal(status: number | undefined, message: string, cause: unknown): ModelAccessRefusedError | undefined {
  if (status !== 403) return undefined;
  const type = typeof cause === "object" && cause !== null && "type" in cause ? cause.type : undefined;
  if (type !== CLIENT_RESTRICTED_GRANT && !message.includes(CLIENT_RESTRICTED_GRANT)) return undefined;
  return new ModelAccessRefusedError(message, { kind: "model" }, { cause });
}

/** Whether the `error` object of a 404 states that the service has no such model for the account, as Fireworks does. A
 *  404 with other fields can have another cause: OpenRouter answers one when no allowed host can take the request. */
export function statesMissingModel(error: { readonly code?: unknown; readonly param?: unknown }): boolean {
  return error.code === "NOT_FOUND" && error.param === "model";
}

/** Terminal provider quota evidence whose durable routing effect is owned by
 * the caller after it saves the failed turn. The bound settlement targets the
 * exact candidate, including its spend mode. */
/** A quota decision this process could not coordinate with the other
 *  processes spending from the account: a suppression the durable authority
 *  did not record, an authority it could not read, or a meter lease it could
 *  not claim. Serving the request from another provider on process-local
 *  state alone would spend a second account while every other process still
 *  believes the first one can serve, so the request fails instead - never
 *  retried, never treated as a connection blip. */
export class QuotaCoordinationError extends Schema.TaggedError<QuotaCoordinationError>()("QuotaCoordination", {
  message: Schema.String,
  /** The provider whose account could not be coordinated, or every provider
   *  the binding names when the authority itself is what failed. */
  provider: Schema.String,
  reason: Schema.String,
}) {}

/** Bodies that name a spent allowance rather than a rate window. Wire-agnostic:
 *  Copilot says "premium request", OpenAI says "insufficient_quota", proxies
 *  vary the phrasing of "usage limit". */
const QUOTA_MESSAGE_PATTERN = /usage.?limit|insufficient_quota|out of budget|quota.?exceeded|premium request/i;
const DEPLETED_CREDIT_PATTERN = /credit balance.*(?:too low|depleted|exhausted)/i;

/** The error codes with which OpenAI and the ChatGPT backend name a spent allowance. */
export const QUOTA_CODES: ReadonlySet<string> = new Set(["insufficient_quota", "usage_not_included", "usage_limit_reached"]);

/** Recognize spent-account evidence from HTTP rejections and SDK stream errors.
 * The OpenAI SDK preserves `insufficient_quota` in `code` on HTTP 429 and
 * statusless SSE errors. Message rules require their known HTTP statuses;
 * unrelated statuses and plain rate limits stay with the caller.
 * The returned quota error retains the original cause. */
export function classifyQuotaError(status: number | undefined, message: string, cause: unknown): QuotaExhaustedError | undefined {
  if (status === 402) return new QuotaExhaustedError(message, { cause });
  if ((status === undefined || status === 429) && typeof cause === "object" && cause !== null && "code" in cause && cause.code === "insufficient_quota") {
    return new QuotaExhaustedError(message, { cause });
  }
  if ((status === 400 || status === 429) && DEPLETED_CREDIT_PATTERN.test(message)) return new QuotaExhaustedError(message, { cause });
  if (status === 429 && QUOTA_MESSAGE_PATTERN.test(message)) return new QuotaExhaustedError(message, { cause });
  return undefined;
}

export const SUBSCRIPTION_PAID_REVIEW_DETAIL = `Subscription paid capacity requires review. Open ${KERNEL_COMMAND_NAMES.auth} and select the account.`;

/** A model that cannot serve now, and why. */
export interface UnservedModel {
  readonly speed?: "fast";
  readonly model: string;
  readonly reason: CapacityWaitReason;
  /** How each provider that rate limited this request, or met it with an outage, answered: its HTTP status and its own
   *  text, redacted and bounded. For a model that is not offered, which refused provider to reconnect. Absent when a
   *  spent limit is what the model waits for. */
  readonly answer?: string;
}

/** The walk exhausted its candidates. Copy is request-local presentation;
 * message and detail retain their existing control and legacy contracts. */
export class AllCandidatesExhaustedError extends Schema.TaggedError<AllCandidatesExhaustedError>()("AllCandidatesExhausted", {
  message: Schema.String,
  detail: Schema.optional(Schema.String),
}) {
  readonly copy?: ProviderErrorCopy;
  /** What a later request can do, from the same evidence as the copy. An
   *  unattended caller, such as an agent of a workflow, waits or retries by it. */
  readonly recovery: ProviderRecovery;
  /** The model that could not serve and why, which a wait for it states (PI-MODEL-063). */
  readonly unserved?: UnservedModel;
  /** Set when every candidate that waiting can clear and that no shared gate
   *  holds failed only because its response stalled, its provider blocked the
   *  request without a reason, or its connection dropped. No route that can
   *  serve now lacks capacity, so an unattended caller counts the failure as
   *  a fresh attempt instead of waiting for `recovery` (PI-AGENT-118). */
  readonly requestFault?: RequestFault;
  /** Set with `requestFault` when a shared gate, such as a spent limit,
   *  holds another candidate. An unattended caller whose fresh attempts are
   *  spent then waits for `recovery` instead of failing (PI-AGENT-118). */
  readonly heldRoutes?: true;

  constructor(input: { message: string; detail?: string; copy?: ProviderErrorCopy; recovery: ProviderRecovery; unserved?: UnservedModel; requestFault?: RequestFault; heldRoutes?: true }) {
    super({ message: input.message, ...(input.detail === undefined ? {} : { detail: input.detail }) });
    this.copy = input.copy;
    this.recovery = input.recovery;
    if (input.unserved !== undefined) this.unserved = input.unserved;
    if (input.requestFault !== undefined) this.requestFault = input.requestFault;
    if (input.heldRoutes === true) this.heldRoutes = true;
  }
}

export class ProviderRequestValidationError extends Error {
  readonly provider: string;
  readonly issue: string;

  constructor(provider: string, issue: string, options?: { cause?: unknown }) {
    super(`${provider} request validation failed: ${issue}`, options);
    this.name = "ProviderRequestValidationError";
    this.provider = provider;
    this.issue = issue;
  }
}

/** Signed thinking no longer matches its conversation prefix. Only an unanswered request that sent thinking can
 *  continue without it. The changed prefix is not refused conversation content. */
export class ThinkingPrefixMismatchError extends ProviderRequestValidationError {
  constructor(provider: string, issue: string, cause: Error, readonly canOmitThinking: boolean) {
    super(provider, issue, { cause });
    this.name = "ThinkingPrefixMismatchError";
  }
}

/** The provider refused the request because of conversation content. It is a request validation error, so the
 *  walk neither retries nor advances: every candidate receives the same content. `cause` is the error the adapter
 *  would throw without this classification, and its message is the failure text the person reads. `reason` is the
 *  provider's own message without a leading wire part path. `part` is the canonical tool result part the refusal
 *  names, or undefined when the refusal names no part that the adapter can locate. `policy` is the provider's code
 *  when it refused the content under its usage policy, such as `cyber_policy`, and undefined when it could not
 *  read the content. */
export class ContentRefusedError extends ProviderRequestValidationError {
  declare readonly cause: Error;
  readonly reason: string;
  readonly part: RefusedPart | undefined;
  readonly policy: string | undefined;

  constructor(provider: string, refused: Error, refusal: { readonly reason: string; readonly part: RefusedPart | undefined; readonly policy?: string }) {
    super(provider, refusal.reason, { cause: refused });
    this.name = "ContentRefusedError";
    this.reason = refusal.reason;
    this.part = refusal.part;
    this.policy = refusal.policy;
  }
}

export class LlmStreamError extends Error {
  readonly retryDelayMs: number | undefined;
  readonly kind: RetryableErrorKind;

  constructor(
    message: string,
    kind: RetryableErrorKind = "unknown",
    retryDelayMs?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LlmStreamError";
    this.kind = kind;
    this.retryDelayMs = retryDelayMs;
  }
}

export class StreamIdleTimeoutError extends LlmStreamError {
  readonly phase: "pre-stream" | "idle";

  constructor(message: string, phase: "pre-stream" | "idle") {
    super(message, "transient");
    this.name = "StreamIdleTimeoutError";
    this.phase = phase;
  }
}

/** The provider blocked the request and named no policy and no reason. The same conversation is served again later, so
 *  the block is retried like a lost connection. It says nothing about other requests, so it marks no outage. */
export class RequestBlockedError extends LlmStreamError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "transient", undefined, options);
    this.name = "RequestBlockedError";
  }
}
