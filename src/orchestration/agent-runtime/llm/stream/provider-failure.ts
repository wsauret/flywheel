import { Schema } from "effect";
import { AuthStoreMutationError } from "../../../../infra/providers/auth/store/auth-store-mutations.js";
import type { AuthStoreCondition } from "../../../../infra/providers/auth/store/auth-store.js";
import { isAbortError } from "../../../../infra/timing/abort.js";
import { summarizeProviderError } from "../../../../infra/providers/llm/errors/provider-error-diagnostic.js";
import { extractProviderErrorDetail, type ProviderRecovery, type ProviderUnavailableCause } from "../../../../infra/providers/llm/errors/provider-error-copy.js";
import { redactSecrets } from "../../../../infra/redact-secrets.js";
import { ChatGptAdapterApiError } from "../chatgpt-adapter-error.js";
import { classifyQuotaError, clientRestrictedRefusal, ContextLengthExceededError, LlmStreamError, ModelAccessRefusedError, OutputLengthExceededError, ProviderRequestValidationError, QuotaCoordinationError, QuotaExhaustedError, RequestBlockedError, RouteUnavailableError, StreamIdleTimeoutError } from "../errors.js";
import { DegenerateRepetitionError } from "./reasoning-repetition.js";
import { ThinkingStallError } from "./thinking-stall.js";

// Raw SDK/HTTP errors are classified ONCE here, at the shared LLM boundary,
// into typed failures; retry policy dispatches on tags only. All duck-typing of
// statuses, headers, and message patterns lives in this module so the schedule
// keeps pure policy (caps, backoff, jitter).

const failureFields = {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  /** Provider-supplied backoff hint (a pre-classified LlmStreamError.retryDelayMs,
   *  else the retry-after-ms / retry-after headers of the wire error). Present
   *  only when the provider genuinely said how long to wait; the in-place retry
   *  of this request waits that long. */
  retryAfterMs: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Unknown),
};
/** Provider adapter authentication failed without an HTTP status. */
export class ProviderAuthenticationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderAuthenticationError";
  }
}

/** Provider says back off (429 or a rate-limit frame): prefers the carried hint. */
class RateLimitFailure extends Schema.TaggedError<RateLimitFailure>()("RateLimitFailure", failureFields) {}
/** Adapter-classified saturation (LlmStreamError kind "overload"): terminal for
 *  the in-stream retry loop; the outer resilience layer owns recovery. */
class OverloadedFailure extends Schema.TaggedError<OverloadedFailure>()("OverloadedFailure", failureFields) {}
/** Network resets, torn streams, timeouts: retryable with exponential backoff. */
class TransientNetworkFailure extends Schema.TaggedError<TransientNetworkFailure>()("TransientNetworkFailure", failureFields) {}
/** 401/403: credentials are wrong or expired; retrying cannot help. */
class AuthFailure extends Schema.TaggedError<AuthFailure>()("AuthFailure", failureFields) {}
/** 400/404 or provider-declared do-not-retry: the request itself is malformed. */
class InvalidRequestFailure extends Schema.TaggedError<InvalidRequestFailure>()("InvalidRequestFailure", failureFields) {}
class ContextOverflowFailure extends Schema.TaggedError<ContextOverflowFailure>()("ContextOverflowFailure", failureFields) {}
class OutputOverflowFailure extends Schema.TaggedError<OutputOverflowFailure>()("OutputOverflowFailure", failureFields) {}
/** The account does not grant this model, or this model at its extended
 *  context window. A retry on the same candidate would repeat it, and the
 *  provider's other models are unaffected, so nothing retries and nothing
 *  marks. Another account can grant the model, so the walk tries the next
 *  candidate. */
class ModelAccessFailure extends Schema.TaggedError<ModelAccessFailure>()("ModelAccessFailure", failureFields) {}
/** The candidate's route cannot run on this machine, such as a provider whose local program is missing. Nothing
 *  reached the provider, so nothing retries on this candidate and nothing marks; the walk tries the next one. */
class RouteUnavailableFailure extends Schema.TaggedError<RouteUnavailableFailure>()("RouteUnavailableFailure", failureFields) {}
/** Quota, credit, or plan entitlement is spent: retrying cannot pay for it. `retryAfterMs` is present only when the
 *  provider refused the request's model on the account until that moment (`QuotaExhaustedError.retryAfterMs`), and
 *  the account's other models are not affected. */
class QuotaExhaustedFailure extends Schema.TaggedError<QuotaExhaustedFailure>()("QuotaExhaustedFailure", failureFields) {}
/** The account's availability could not be coordinated across processes:
 *  retrying would spend an account the other processes are still metering. */
class QuotaCoordinationFailure extends Schema.TaggedError<QuotaCoordinationFailure>()("QuotaCoordinationFailure", failureFields) {}
/** A strict credential-store mutation refused bytes that this request captured. */
class AuthConditionFailure extends Error {
  readonly _tag = "AuthConditionFailure" as const;
  constructor(readonly conditions: readonly AuthStoreCondition[], override readonly cause: AuthStoreMutationError) {
    super(cause.message, { cause });
  }
}
class RequestAbortedFailure extends Schema.TaggedError<RequestAbortedFailure>()("RequestAbortedFailure", failureFields) {}
/** The response's reasoning collapsed into repetition (`DegenerateRepetitionError`). The provider served the
 *  request, so nothing fails over and nothing marks; the admitted request resamples it on the same candidate. */
class DegenerateRepetitionFailure extends Schema.TaggedError<DegenerateRepetitionFailure>()("DegenerateRepetitionFailure", {
  ...failureFields,
  ratio: Schema.Number,
  windowChars: Schema.Number,
  reasoningChars: Schema.Number,
}) {}
/** Unrecognized failures stay outside the automatic provider failover walk. */
class UnknownProviderFailure extends Schema.TaggedError<UnknownProviderFailure>()("UnknownProviderFailure", failureFields) {}

export type ProviderFailure =
  | RateLimitFailure
  | OverloadedFailure
  | TransientNetworkFailure
  | AuthFailure
  | InvalidRequestFailure
  | ContextOverflowFailure
  | OutputOverflowFailure
  | ModelAccessFailure
  | RouteUnavailableFailure
  | QuotaExhaustedFailure
  | QuotaCoordinationFailure
  | AuthConditionFailure
  | RequestAbortedFailure
  | DegenerateRepetitionFailure
  | UnknownProviderFailure;

/** The failures the access-provider chain may answer by trying the next
 *  candidate: this candidate cannot serve the request right now because its
 *  own quota is spent, it is throttling, it is saturated, it is unreachable,
 *  or its account does not grant the model. Every other failure is about the
 *  request and would repeat on any candidate, so the chain never sees it and
 *  the request surfaces it under its own name. */
export type FailoverFailure = RateLimitFailure | OverloadedFailure | TransientNetworkFailure | QuotaExhaustedFailure | AuthConditionFailure | ModelAccessFailure | RouteUnavailableFailure;

export function isFailoverFailure(failure: ProviderFailure): failure is FailoverFailure {
  switch (failure._tag) {
    case "RateLimitFailure":
    case "OverloadedFailure":
    case "TransientNetworkFailure":
    case "QuotaExhaustedFailure":
    case "AuthConditionFailure":
    case "ModelAccessFailure":
    case "RouteUnavailableFailure":
      return true;
    case "AuthFailure":
    case "InvalidRequestFailure":
    case "ContextOverflowFailure":
    case "OutputOverflowFailure":
    case "QuotaCoordinationFailure":
    case "RequestAbortedFailure":
    case "DegenerateRepetitionFailure":
    case "UnknownProviderFailure":
      return false;
    default: {
      const exhaustive: never = failure;
      return exhaustive;
    }
  }
}

/** A failure raised by the provider SDK during one request attempt.
 *
 * `failure` is the canonical classification used by policy. `cause` is the
 * exact value raised at the SDK boundary, including non-Error values.
 */
export class ProviderAttemptFailure extends Error {
  readonly failure: Exclude<ProviderFailure, QuotaCoordinationFailure | RequestAbortedFailure>;
  override readonly cause: unknown;

  constructor(failure: Exclude<ProviderFailure, QuotaCoordinationFailure | RequestAbortedFailure>, cause: unknown) {
    super(failure.message, { cause });
    this.name = "ProviderAttemptFailure";
    this.failure = failure;
    this.cause = cause;
  }
}

/** Which reason the terminal error presents for a candidate the provider walk passed. */
export function failureCopyCause(failure: FailoverFailure): ProviderUnavailableCause {
  if (failure._tag === "QuotaExhaustedFailure") return "quota";
  if (failure._tag === "ModelAccessFailure") return failure.cause instanceof ModelAccessRefusedError && failure.cause.refusal.kind === "extended-context" ? "extended_context" : "model_access";
  if (failure._tag === "AuthConditionFailure") return "ineligible";
  // A route that cannot run on this machine comes back only when a person
  // installs or repairs its program, so waiting does not clear it.
  if (failure._tag === "RouteUnavailableFailure") return "route_unavailable";
  if (failure._tag === "RateLimitFailure") return "rate_limit";
  if (failure.cause instanceof ThinkingStallError || (failure.cause instanceof StreamIdleTimeoutError && failure.cause.phase === "idle")) return "stall";
  if (failure.cause instanceof RequestBlockedError) return "blocked";
  const status = statedStatus(failure);
  if (status !== undefined && status >= 500 && status !== 529) return "server_error";
  return failure._tag === "OverloadedFailure" ? "overload" : "connection";
}

/** The HTTP status that the provider stated. Adapters can classify a 503 as overload while retaining the status only in
 *  the SDK cause, so this reads the existing diagnostic projection, not prose. */
function statedStatus(failure: ProviderFailure): number | undefined {
  let diagnostic = summarizeProviderError(failure);
  while (diagnostic.status === undefined && diagnostic.cause !== undefined) diagnostic = diagnostic.cause;
  return diagnostic.status;
}

/** The status with which the SDKs start an error message, and their words for a response without a body. Neither is
 *  the server's own text. */
const SDK_MESSAGE_FRAME = /^\d{3}\s+(?:status code \(no body\)$)?/;

/** A rate limit, an outage, or a block as the provider itself answered it: the HTTP status when it stated one, and its
 *  own text on one line, redacted. A person who waits on the provider reads it (PI-MODEL-063). Undefined for spent quota, and
 *  for a failure that the provider did not state, such as a lost connection. */
export function providerAnswer(failure: ProviderFailure): string | undefined {
  if (!isProviderAttributedFailure(failure) && !(failure.cause instanceof RequestBlockedError)) return undefined;
  const status = statedStatus(failure);
  const text = extractProviderErrorDetail(redactSecrets(failure.message)).replace(/\s+/g, " ").replace(SDK_MESSAGE_FRAME, "").trim();
  const answer = [status === undefined ? "" : `HTTP ${status}`, text].filter((part) => part !== "").join(", ");
  if (answer === "") return undefined;
  return /[.!?]$/.test(answer) ? answer : `${answer}.`;
}

/** What a later run can do after a request failed with `failure`, which is the
 *  normalized classification of its attempt. A rejected request, a rejected
 *  credential, and a model the account does not grant need a person; every
 *  other failure can clear, so a later run may send again. */
export function providerRecovery(failure: ProviderFailure): ProviderRecovery {
  switch (failure._tag) {
    case "InvalidRequestFailure":
    case "AuthFailure":
    case "ModelAccessFailure":
      return { kind: "none" };
    default:
      return { kind: "retry" };
  }
}

/** Positive evidence that the provider's service itself failed. The default
 *  stance is that a failure is NOT an outage: a durable mark puts the route
 *  behind the others for every session on this machine, so it must rest on
 *  something the provider actually stated. That evidence is an HTTP failure status, a
 *  provider-declared backoff, or a backend error frame, read directly or
 *  through the stream error an adapter wrapped it in. A connection that went
 *  away states nothing: a reset, a timeout, an abnormal WebSocket close, an
 *  idle watchdog, a thinking stall. Each can equally be this machine's own
 *  doing (a sleeping laptop, a flaky proxy, a user abort, a local defect),
 *  so none of them marks. Distinct from `isFailoverFailure` advancing the
 *  walk, which is request-local and stays liberal. */
export function isProviderAttributedFailure(failure: ProviderFailure): boolean {
  switch (failure._tag) {
    case "RateLimitFailure":
    case "OverloadedFailure":
    case "TransientNetworkFailure":
      break;
    default:
      return false;
  }
  if (failure.status !== undefined || failure.retryAfterMs !== undefined) return true;
  return isProviderStated(failure.cause instanceof LlmStreamError ? failure.cause.cause : failure.cause);
}

/** Whether a wire error is the provider's own word: an HTTP status or a
 *  ChatGPT backend error frame, as opposed to the transport reporting that
 *  the connection is gone. */
function isProviderStated(wire: unknown): boolean {
  return httpStatusOf(wire) !== undefined || wire instanceof ChatGptAdapterApiError || providerServiceCode(wire) !== undefined;
}

/** Streaming SDK errors can retain the provider's code or type without a status. */
function providerServiceCode(error: unknown): "rate_limit_exceeded" | "overloaded_error" | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  for (const value of ["code" in error ? error.code : undefined, "type" in error ? error.type : undefined]) {
    if (value === "rate_limit_exceeded" || value === "overloaded_error") return value;
  }
  return undefined;
}

const HTTP_STATUS_CODE = /^[1-5]\d\d$/;

/** The HTTP status that a wire error states: its numeric `status`, or, when it has none, a `code` that is an HTTP
 *  status as a number or a string of digits. An OpenAI-compatible provider that fails after its stream started can
 *  only send the status inside the error event, for example OpenRouter's `{"error":{"code":502}}`, and the SDK keeps
 *  it as `code` with no `status`. Undefined when the error states no HTTP status. */
export function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("status" in error && typeof error.status === "number") return error.status;
  if (!("code" in error)) return undefined;
  const code = typeof error.code === "number" ? String(error.code) : error.code;
  return typeof code === "string" && HTTP_STATUS_CODE.test(code) ? Number(code) : undefined;
}

function hasHeaders<Failure>(error: Failure): error is Failure & { headers: { get(name: string): string | null } } {
  if (typeof error !== "object" || error === null || !("headers" in error)) return false;
  const headers = error.headers;
  return (
    typeof headers === "object" &&
    headers !== null &&
    "get" in headers &&
    typeof headers.get === "function"
  );
}

function isOverloadedEnvelope(error: unknown): boolean {
  return httpStatusOf(error) === 529 ||
    (error instanceof Error && error.message.includes('"type":"overloaded_error"'));
}

// Network resets and torn streams are transient; a torn JSON stream can surface
// as a SyntaxError.
const NETWORK_ERROR_PATTERN =
  /Premature close|request ended without sending any chunks|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|socket hang up|Connection reset by peer|connection.?refused|connection.?lost|websocket.?closed|other side closed|fetch failed|upstream.?connect|reset before headers|http2 request did not get a response|terminated/i;

export function isTransientNetworkError(error: unknown): boolean {
  // The runtime's fetch ends a response that stays silent for 300 s with a TimeoutError, also after its first bytes.
  // That is the same stall as a response that sends only headers, which the Anthropic client reports as a connection
  // timeout, so both retry in place.
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  if (!(error instanceof Error)) return false;
  if ("code" in error && (error.code === "ERR_STREAM_PREMATURE_CLOSE" || (httpStatusOf(error) === undefined && error.code === "ECONNRESET"))) return true;
  if (error instanceof SyntaxError) return true; // torn stream → broken JSON
  return NETWORK_ERROR_PATTERN.test(error.message);
}

/** A provider-declared wait up to this bound delays the retry in place. A longer one ends the candidate's retries, and
 *  without another route it becomes the agent's own capacity wait (ARCH-PROVIDERS-028). A provider adapter that knows
 *  its service states a spent window's reset as a longer wait reads such an answer as spent usage, not throttling. */
export const RETRY_AFTER_MAX_MS = 60_000;

/** `ms` when it is a time still to come, else undefined. */
function usableWaitMs(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The provider's backoff hint, in milliseconds, from the `retry-after-ms` or `retry-after` response header of
 *  `error`, or undefined when it has no headers or no usable hint. */
export function getRetryAfterMs(error: unknown): number | undefined {
  if (!hasHeaders(error)) return undefined;

  // Anthropic and OpenAI/ChatGPT backend both emit `retry-after-ms` for millisecond-resolution
  // backoff hints. Prefer it over `retry-after` (which rounds to seconds).
  const preciseMs = usableWaitMs(Number(error.headers.get("retry-after-ms")));
  if (preciseMs !== undefined) return preciseMs;

  const value = error.headers.get("retry-after");
  if (!value) return undefined;

  // Only a value that is not a number is a date: `Date.parse` reads "-2050" as the year 2050.
  const seconds = Number(value);
  return usableWaitMs(Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1_000);
}

/** The wait that the provider declared for a retryable failure: the delay that an adapter parsed from the
 *  provider's text (`parsedMs`), else the response header of the wire error. */
function declaredWait(wire: unknown, parsedMs?: number): { readonly retryAfterMs?: number } {
  const retryAfterMs = usableWaitMs(parsedMs) ?? getRetryAfterMs(wire);
  return retryAfterMs === undefined ? {} : { retryAfterMs };
}

/** Whether the status refuses the credential itself, which only a new login or key clears. */
function refusesCredential(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Classify a raw provider error into exactly one typed failure. Pre-classified
 *  LlmStreamError kinds map 1:1; raw SDK/HTTP errors are probed here and
 *  nowhere else. Unrecognized errors remain UnknownProviderFailure. */
export function classifyProviderFailure(error: unknown): ProviderFailure {
  if (isAbortError(error)) {
    return new RequestAbortedFailure({ message: messageOf(error), cause: error });
  }

  if (error instanceof LlmStreamError) {
    const status = httpStatusOf(error.cause);
    const base = {
      message: error.message,
      ...(status !== undefined ? { status } : {}),
      ...declaredWait(error.cause, error.retryDelayMs),
      cause: error,
    };
    switch (error.kind) {
      case "rate_limit": return new RateLimitFailure(base);
      case "overload": return new OverloadedFailure(base);
      case "transient": return new TransientNetworkFailure(base);
      case "unknown": return new UnknownProviderFailure(base);
    }
  }

  if (error instanceof ContextLengthExceededError) {
    return new ContextOverflowFailure({ message: error.message, cause: error });
  }
  if (error instanceof OutputLengthExceededError) {
    return new OutputOverflowFailure({ message: error.message, cause: error });
  }
  if (error instanceof ModelAccessRefusedError) {
    return new ModelAccessFailure({ message: error.message, cause: error });
  }
  if (error instanceof RouteUnavailableError) {
    return new RouteUnavailableFailure({ message: error.message, cause: error });
  }
  if (error instanceof QuotaExhaustedError) {
    return new QuotaExhaustedFailure({ message: error.message, ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }), cause: error });
  }
  if (error instanceof QuotaCoordinationError) {
    return new QuotaCoordinationFailure({ message: error.message, cause: error });
  }
  if (error instanceof AuthStoreMutationError) {
    return new AuthConditionFailure(error.conditions, error);
  }
  if (error instanceof ProviderRequestValidationError) {
    return new InvalidRequestFailure({ message: error.message, cause: error });
  }
  if (error instanceof ProviderAuthenticationError) {
    return new AuthFailure({ message: error.message, cause: error });
  }
  // The watchdog's inference that the provider stopped delivering mid-turn:
  // another candidate is the remedy, exactly as for an outage, but silence is
  // not wire evidence, so `isProviderAttributedFailure` never marks on it.
  if (error instanceof ThinkingStallError) {
    return new TransientNetworkFailure({ message: error.message, cause: error });
  }
  if (error instanceof DegenerateRepetitionError) {
    return new DegenerateRepetitionFailure({ message: error.message, ratio: error.ratio, windowChars: error.windowChars, reasoningChars: error.reasoningChars, cause: error });
  }

  const status = httpStatusOf(error);
  const base = {
    message: messageOf(error),
    ...(status !== undefined ? { status } : {}),
    cause: error,
  };

  // The provider's explicit do-not-retry/do-retry header wins over status
  // heuristics: "false" below 500 is a terminal request defect; "true" forces
  // an otherwise-terminal status back into the retryable lane. "false" gives no
  // reason, and Claude sends it with every refused login and key, so a refused
  // credential keeps its own class.
  let forceRetryable = false;
  if (hasHeaders(error)) {
    const shouldRetry = error.headers.get("x-should-retry");
    if (shouldRetry === "false" && status !== undefined && status < 500 && !refusesCredential(status)) {
      return new InvalidRequestFailure(base);
    }
    if (shouldRetry === "true") forceRetryable = true;
  }

  if (classifyQuotaError(status, base.message, error)) {
    return new QuotaExhaustedFailure(base);
  }

  const serviceCode = status === undefined ? providerServiceCode(error) : undefined;
  if (status === 429 || serviceCode === "rate_limit_exceeded") {
    return new RateLimitFailure({ ...base, ...declaredWait(error) });
  }
  if (isOverloadedEnvelope(error) || serviceCode === "overloaded_error") {
    return new OverloadedFailure({ ...base, ...declaredWait(error) });
  }

  const refusal = clientRestrictedRefusal(status, base.message, error);
  if (refusal) return new ModelAccessFailure({ ...base, cause: refusal });

  if (!forceRetryable && status !== undefined) {
    if (refusesCredential(status)) return new AuthFailure(base);
    if (status === 400 || status === 404) return new InvalidRequestFailure(base);
    // 501 states a permanent condition (not implemented), unlike its 5xx siblings.
    if (status === 501) return new InvalidRequestFailure(base);
  }

  // Every other 5xx is a transient upstream failure. Gateway and edge errors
  // often arrive with no recognizable body, and an unclassified status-bearing
  // failure would land in UnknownProviderFailure, which the outage policy
  // treats as unattributable - wrong for a status the wire itself stated.
  if ((status !== undefined && status >= 500) || isTransientNetworkError(error)) {
    return new TransientNetworkFailure({ ...base, ...declaredWait(error) });
  }

  return new UnknownProviderFailure(base);
}

/** Normalize one SDK failure while retaining both its outer provenance and the
 * first typed failure in its cause chain. Abort and quota-coordination failures
 * take precedence because they are strict stops even when an SDK wraps them. */
export function normalizeProviderAttemptFailure(error: unknown): ProviderAttemptFailure {
  if (error instanceof ProviderAttemptFailure) return error;

  const outerFailure = classifyProviderFailure(error);
  if (outerFailure._tag === "RequestAbortedFailure" || outerFailure._tag === "QuotaCoordinationFailure") {
    throw error;
  }

  const visited = new Set<unknown>([error]);
  let current = error instanceof Error ? error.cause : undefined;
  let knownFailure = outerFailure._tag === "UnknownProviderFailure" ? undefined : outerFailure;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const failure = classifyProviderFailure(current);
    if (failure._tag === "RequestAbortedFailure" || failure._tag === "QuotaCoordinationFailure") {
      throw current;
    }
    if (knownFailure === undefined && failure._tag !== "UnknownProviderFailure") {
      knownFailure = failure;
    }
    current = current instanceof Error ? current.cause : undefined;
  }

  return new ProviderAttemptFailure(knownFailure ?? outerFailure, error);
}
