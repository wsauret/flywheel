import Anthropic from "@anthropic-ai/sdk";
import type { SDKAssistantMessageError, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { Effect } from "effect";
import { withServiceBody } from "../../../agent-runtime/llm/adapters/anthropic/anthropic-adapter-helpers.js";
import { ContextLengthExceededError, extendedContextRefusal, LlmStreamError, ModelAccessRefusedError, QuotaExhaustedError, StreamIdleTimeoutError } from "../../../agent-runtime/llm/errors.js";
import type { QuotaExhaustionObservation } from "../../../agent-runtime/llm/routing/provider-availability-types.js";
import { getRetryAfterMs, ProviderAuthenticationError, RETRY_AFTER_MAX_MS } from "../../../agent-runtime/llm/stream/provider-failure.js";
import { eventUsageWindows, type UsageWindows } from "../account-usage.js";
import type { ReplayAcks } from "./in-place.js";
import { CLAUDE_AGENT_SDK_LOGIN_COMMAND } from "../names.js";
import { isUsageLimitText } from "../engine/query-launcher.js";
import { wireFailure, type WireFailure } from "../engine/service-requests.js";
import type { StderrSignal } from "../engine/stderr-signals.js";

/** An assistant message that carries the CLI's error for the current request. */
export interface CliErrorReport {
  readonly error: SDKAssistantMessageError;
  /** The CLI's error text, such as "API Error: Stream idle timeout - no chunks received". */
  readonly text: string;
}

/** The `result` that ends one CLI turn. */
export interface CliTurnResult {
  readonly isError: boolean;
  /** The HTTP status of the failed request, when the CLI received one. */
  readonly status: number | null;
  readonly terminalReason: string | undefined;
  readonly text: string;
  /** The user message that started the turn, as the bridge named it. The answer to a replayed row names that row. */
  readonly userMessageUuid: string | undefined;
}

/** One SDK message, sorted into the input that the bridge's pump reads. */
export type SdkInput =
  /** A stream event of the main conversation, for the request that the bridge admitted. */
  | { readonly kind: "event"; readonly event: BetaRawMessageStreamEvent }
  /** The CLI's heartbeat while bytes arrive. Native drops pings too, so the stall watchdog never sees one (rule 8). */
  | { readonly kind: "ping" }
  /** The CLI starts a turn. `plugins` names each plugin that the CLI loaded. `perTurnEffort` states whether the CLI also
   *  sends the request's effort inside the conversation, at the newest message, for its model: undefined when the CLI
   *  does not state it. */
  | { readonly kind: "init"; readonly sessionId: string; readonly cliVersion: string; readonly plugins: readonly string[]; readonly perTurnEffort: boolean | undefined }
  /** The CLI stopped sending the effort inside the conversation, as after a refusal of it. */
  | { readonly kind: "per-turn-effort"; readonly active: boolean }
  | { readonly kind: "cli-error"; readonly report: CliErrorReport }
  /** The service refused the response, and no fallback model takes it. The stream still brings the refusal stop
   *  reason after the CLI's error report of it (CLI 2.1.295). */
  | { readonly kind: "refusal" }
  | { readonly kind: "turn-result"; readonly result: CliTurnResult }
  /** The CLI's usage report after a response. `windows` holds the account's plan windows when the report names them. */
  | { readonly kind: "rate-limit"; readonly info: RateLimitReport; readonly billing: ResponseBilling; readonly windows?: UsageWindows }
  /** Everything the bridge reads elsewhere or not at all: per-block assistant copies, user echoes, status. */
  | { readonly kind: "ignored" };

/** The fields of the CLI's rate-limit event that the bridge reads. */
type RateLimitReport = Pick<SDKRateLimitInfo, "status" | "rateLimitType" | "utilization" | "resetsAt" | "overageStatus" | "isUsingOverage" | "overageInUse">;

/**
 * What one rate-limit event states about the response before it. The CLI reads the service's usage headers when a
 * response ends and emits the event only when its reading changes, and always after the first response of its
 * process (CLI 2.1.295). `extra-usage`: the account served the response from Claude extra usage. The CLI sets
 * `isUsingOverage` when a spent window's overflow goes to extra usage, `overageInUse` copies the service's own
 * overage-in-use header, and an `overage` window is extra usage itself. `included`: the event names a usage window
 * and no extra usage. `refused`: the event names no usage window and states `rejected`, as for a 429 without the
 * service's usage headers (CLI 2.1.296) or for too many concurrent requests (`concurrents`, CLI 2.1.321). The service
 * refused the request, so the response spent no usage. `unconfirmed`: the event names no usage window, as for a
 * response without the service's usage headers, so nothing shows which usage served it.
 */
type ResponseBilling = "included" | "extra-usage" | "refused" | "unconfirmed";

function responseBilling(info: RateLimitReport): ResponseBilling {
  if (info.isUsingOverage === true || info.overageInUse === true || info.rateLimitType === "overage") return "extra-usage";
  if (info.rateLimitType !== undefined && USAGE_WINDOWS.has(info.rateLimitType)) return "included";
  return info.status === "rejected" ? "refused" : "unconfirmed";
}

/** Sorts one SDK message. Messages from a CLI subagent cannot occur, because the CLI declares no tools of its
 *  own, and they are ignored. */
export function classifySdkMessage(message: SDKMessage): SdkInput {
  switch (message.type) {
    case "stream_event": {
      if (message.parent_tool_use_id !== null) return { kind: "ignored" };
      // The CLI's heartbeat is outside the SDK's declared event union.
      return String(message.event.type) === "ping" ? { kind: "ping" } : { kind: "event", event: message.event };
    }
    case "assistant": {
      if (message.parent_tool_use_id !== null || message.error === undefined) return { kind: "ignored" };
      const text = message.message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
      return { kind: "cli-error", report: { error: message.error, text } };
    }
    case "result":
      return {
        kind: "turn-result",
        result: message.subtype === "success"
          ? { isError: message.is_error, status: message.api_error_status ?? null, terminalReason: message.terminal_reason, text: message.result, userMessageUuid: message.user_message_uuid }
          : { isError: true, status: null, terminalReason: message.terminal_reason, text: message.errors.join("\n"), userMessageUuid: message.user_message_uuid },
      };
    case "system":
      if (message.subtype === "init") {
        return { kind: "init", sessionId: message.session_id, cliVersion: message.claude_code_version, plugins: message.plugins.map(({ name }) => name), perTurnEffort: perTurnEffortActive(message) };
      }
      // The SDK's declared subtypes omit the CLI's refusal notice and its per-turn effort change (CLI 2.1.296).
      if (String(message.subtype) === "per_turn_effort_changed") return { kind: "per-turn-effort", active: perTurnEffortActive(message) ?? false };
      return String(message.subtype) === "model_refusal_no_fallback" ? { kind: "refusal" } : { kind: "ignored" };
    case "rate_limit_event": {
      const { status, rateLimitType, utilization, resetsAt, overageStatus, isUsingOverage, overageInUse } = message.rate_limit_info;
      const info = { status, rateLimitType, utilization, resetsAt, overageStatus, isUsingOverage, overageInUse };
      const windows = eventUsageWindows(message.rate_limit_info);
      return { kind: "rate-limit", info, billing: responseBilling(info), ...(windows === undefined ? {} : { windows }) };
    }
    default:
      return { kind: "ignored" };
  }
}

/** The CLI's internal `per_turn_effort_active` field, which the SDK's declared types omit (CLI 2.1.296). */
function perTurnEffortActive(message: SDKMessage): boolean | undefined {
  const active = "per_turn_effort_active" in message ? message.per_turn_effort_active : undefined;
  return typeof active === "boolean" ? active : undefined;
}

type UsageWindow = NonNullable<SDKRateLimitInfo["rateLimitType"]>;

/** The usage windows that the SDK declares. The engine also rejects requests on limits that are no usage window, such
 *  as too many concurrent requests (`concurrents`, CLI 2.1.321), which the SDK's declared type omits. */
const USAGE_WINDOWS: ReadonlySet<string> = new Set<UsageWindow>(["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_overage_included", "overage"]);

/** The windows that spend one model's allowance only, which the account's other models do not spend. */
const MODEL_WINDOWS: ReadonlySet<UsageWindow> = new Set(["seven_day_opus", "seven_day_sonnet", "seven_day_overage_included"]);

/** A spent usage window that a rejected rate-limit event named. `account`: the window covers every model on the
 *  account, which is spent until `resetsAtMs` (epoch ms). `model`: the window spends one model's allowance, until
 *  `resetsAtMs` when the event stated it, so the event says nothing about the account's other models. */
export type UsageLimitRejection =
  | { readonly scope: "account"; readonly resetsAtMs: number }
  | { readonly scope: "model"; readonly resetsAtMs?: number };

/** The spent usage window that one rate-limit event names, or undefined when the event rejected nothing, rejected the
 *  request on a limit that is no usage window, or named a window of the account without its reset: such an event
 *  cannot bound the whole account, so the request keeps its own answer's scope and reset. */
export function usageLimitRejection(info: Pick<SDKRateLimitInfo, "status" | "rateLimitType" | "resetsAt">): UsageLimitRejection | undefined {
  if (info.status !== "rejected" || info.rateLimitType === undefined || !USAGE_WINDOWS.has(info.rateLimitType)) return undefined;
  if (MODEL_WINDOWS.has(info.rateLimitType)) return info.resetsAt === undefined ? { scope: "model" } : { scope: "model", resetsAtMs: info.resetsAt * 1000 };
  return info.resetsAt === undefined ? undefined : { scope: "account", resetsAtMs: info.resetsAt * 1000 };
}

/** Whether the CLI's error text reports the account's spent allowance. The engine writes its usage-limit text for every
 *  limit that rejected the request (CLI 2.1.321), so the text reports the account's spent usage only when the query's
 *  last rejected rate-limit event named a window of the whole account (`rejection`). A spent window of one model is
 *  the service's own answer to decide, which states its reset (`wireFailure`), and any other limit, such as too many
 *  concurrent requests, is throttling (PI-MODEL-060). */
export function reportsSpentUsage(text: string, rejection: UsageLimitRejection | undefined): rejection is Extract<UsageLimitRejection, { readonly scope: "account" }> {
  return rejection?.scope === "account" && isUsageLimitText(text);
}

/**
 * Reads one query's SDK messages until the stream ends and hands each one, sorted, to `onInput`. The turn result that
 * answers a replayed row settles its wait in `acks` and never reaches `onInput`. When the stream ends, fails, or the
 * reading fiber is interrupted, every open wait fails. The effect succeeds when the stream ended and fails with the
 * stream's own failure.
 */
export function readSdkMessages(messages: AsyncIterable<SDKMessage>, acks: Pick<ReplayAcks, "settle" | "end">, onInput: (input: SdkInput) => void): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const iterator = messages[Symbol.asyncIterator]();
    while (true) {
      // The stream's own failure, such as the SDK's report that the CLI exited, names the cause; Effect's wrapper does not.
      const next = yield* Effect.tryPromise({ try: () => iterator.next(), catch: (error) => error instanceof Error ? error : new Error(String(error)) });
      if (next.done === true) return;
      const input = readSdkMessage(next.value, acks);
      if (input !== undefined) onInput(input);
    }
  }).pipe(Effect.ensuring(Effect.sync(() => { acks.end(); })));
}

/** One SDK message, sorted for the query's owner, or undefined for the turn result that answers a replayed row: that
 *  result settles its wait in `acks` and never reaches the owner. */
export function readSdkMessage(message: SDKMessage, acks: Pick<ReplayAcks, "settle">): SdkInput | undefined {
  const input = classifySdkMessage(message);
  return input.kind === "turn-result" && acks.settle(input.result.userMessageUuid) ? undefined : input;
}

/**
 * The error map. A request that the CLI ended with an error rejects the adapter's pending read with the error that
 * native Flywheel would raise, so the adapter's own classification, retry, and outage marks apply unchanged. The
 * bridge passes the assistant error and the turn result that follows it; either can be missing. A turn result that
 * is not an error states nothing about the failure: after a cut the step gate refuses the CLI's resume, and the CLI
 * then ends its turn as a success that holds the partial text. The stream decides that class, a transient cut.
 * `wire` is the service's own answer to the request when the CLI's debug output logged it and the bridge kept it for
 * the turn's end: then the failure is the native error of that answer, except where the CLI's text reports the
 * account's spent allowance or a refusal of one model, which the CLI reads from the service's usage headers. A spent
 * window of one model is that answer too: its 429 states the window's reset, which the Claude adapter's classification
 * (`classifyAnthropicError`) reads.
 * The account's spent allowance (`reportsSpentUsage`) is recorded at this boundary, as the ChatGPT adapter records its
 * own at its transport: only that class calls `markQuotaExhausted`, with the reset of the account window that the
 * CLI's rejected rate-limit event named (`rejection`), and the error carries the observation, so the walk records
 * nothing a second time.
 * A 429 after a rejected window of one model with its reset is that model's spent usage until that reset
 * (`modelWindowSpent`), whose stated wait lets the walk hold only the request's model on the account. Only the chat
 * bridge reaches it: its query serves one model, so the query's last report is about the request's model. A shared
 * host's last report can be another agent's, and the host passes this map no 429 that its report did not widen to the
 * whole account.
 */
export function cliFailure(report: CliErrorReport | undefined, turnResult: CliTurnResult | undefined, markQuotaExhausted: QuotaMark, rejection: UsageLimitRejection | undefined, wire?: WireFailure): Error {
  const result = turnResult?.isError === true ? turnResult : undefined;
  const text = report?.text || result?.text || "The Claude CLI ended the request without a stop reason";
  const status = result?.status ?? null;
  if (/Stream idle timeout/u.test(text)) return new StreamIdleTimeoutError(text, "idle");
  if (reportsSpentUsage(text, rejection)) return quotaFailure(text, () => markQuotaExhausted(rejection.resetsAtMs));
  // The CLI states both refusals of one model only in its error kind and text: a 404 is `model_not_found`, and a
  // long-context refusal is a 429 `rate_limit` (its own `long_context_credits_required` does not reach the SDK).
  if (report?.error === "model_not_found") return new ModelAccessRefusedError(text, { kind: "model" });
  const refusal = extendedContextRefusal(text);
  if (refusal) return refusal;
  const modelSpent = modelWindowSpent(text, rejection, wire?.status ?? status, wire);
  if (modelSpent) return modelSpent;
  if (wire !== undefined) return wireFailure(wire);
  if (report?.error === "authentication_failed") return loginRefusal(text);
  // The CLI blocks locally near its model window and sends no request.
  if (result?.terminalReason === "blocking_limit" || result?.terminalReason === "prompt_too_long" || /prompt is too long/iu.test(text)) {
    return new ContextLengthExceededError(text);
  }
  // The CLI refuses an image above its own limit and sends no request. The service refuses such an image with a 400
  // (not verified live), so the request fails in the class that native Flywheel gets.
  if (result?.terminalReason === "image_error") return badRequest(text);
  // Without the service's answer, a 429 is throttling: the engine writes its usage-limit text for every limit that
  // rejected the request, so that text states spent usage only beside a rejected window of the whole account
  // (`reportsSpentUsage`, above). The cause keeps the status, the provider's own word, without the text.
  if (status === 429) return new LlmStreamError(text, "rate_limit", undefined, { cause: Object.assign(new Error("429 rate limited"), { status }) });
  if (status !== null) return withServiceBody(Anthropic.APIError.generate(status, { type: "error", error: { type: errorType(report?.error), message: text } }, text, new Headers()));
  return transportTimeout(text) ?? new LlmStreamError(text, "transient");
}

/** The spent usage of the request's model, as a quota failure with a stated wait, when the query's last rejected
 *  rate-limit event named a window of one model with its reset and the request failed with a 429. The service's own
 *  answer can state the window's reset as a wait longer than the retries in place, which then decides; an answer
 *  without one, such as a usage-limit text that names no reset, or no captured answer at all, would otherwise spend
 *  the whole account or read as throttling. Undefined when the reset has passed. */
function modelWindowSpent(text: string, rejection: UsageLimitRejection | undefined, status: number | null | undefined, wire: WireFailure | undefined): QuotaExhaustedError | undefined {
  if (rejection?.scope !== "model" || rejection.resetsAtMs === undefined || status !== 429) return undefined;
  const statedMs = wire === undefined ? undefined : getRetryAfterMs(wireFailure(wire));
  const retryAfterMs = statedMs !== undefined && statedMs > RETRY_AFTER_MAX_MS ? statedMs : rejection.resetsAtMs - Date.now();
  // No cause: the Claude adapter's classification (`classifyAnthropicError`) reads an error's cause again, which would
  // drop the stated wait.
  return retryAfterMs > 0 ? new QuotaExhaustedError(text, { retryAfterMs }) : undefined;
}

/**
 * The engine's own end of a request that got a response without an event, which carries no status, rebuilt as the
 * error that native's client raises for the same response (fake host, CLI 2.1.296 beside the native adapter). After
 * headers with no bytes both end with the Anthropic client's connection timeout ("Request timed out"), and after
 * bytes with no event both end with the runtime's fetch timeout ("The operation timed out."). The engine ends at
 * 360 s, native at 300 s. The shared classifier then gives both routes the same failure.
 */
function transportTimeout(text: string): Error | undefined {
  if (/Request timed out/u.test(text)) return new Anthropic.APIConnectionTimeoutError();
  return /The operation timed out/u.test(text) ? new DOMException("The operation timed out.", "TimeoutError") : undefined;
}

/** The CLI's refusal of its login without a response of the service, such as "Not logged in · Please run /login".
 *  Its advice names the CLI's own command, so Flywheel's login command replaces it. */
function loginRefusal(text: string): ProviderAuthenticationError {
  const reason = text.replace(/\s*·\s*Please run \/login\.?$/u, "").replace(/\.?$/u, ".");
  return new ProviderAuthenticationError(`${reason} Run: ${CLAUDE_AGENT_SDK_LOGIN_COMMAND}`);
}

/** Marks the account's allowance spent until `resetsAtMs`, or until the safe recheck when the CLI reported no reset
 *  (`ProviderAvailability.markQuotaExhausted` for the bridge's candidate). With `cause` `extra-usage-stop`, the
 *  extra-usage guard stopped the account, which the account's row records as such
 *  (`ProviderAvailability.markExtraUsageStop`). It throws `QuotaCoordinationError` when the account's row does not
 *  take the mark. */
export type QuotaMark = (resetsAtMs: number | undefined, cause?: "extra-usage-stop") => QuotaExhaustionObservation;

/** The quota error that carries the account's mark. A mark that the account's row does not take fails the request
 *  with that coordination error instead, as on native. */
export function quotaFailure(text: string, mark: () => QuotaExhaustionObservation): Error {
  try {
    return new QuotaExhaustedError(text, { quotaObservation: mark() });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** The failure of an open request whose resend the CLI announced on stderr. The signal holds no CLI text. */
export function cliResendFailure(signal: StderrSignal): Error {
  const message = `The Claude CLI resent the request after a failure it did not report (${signal.tag})`;
  return signal.failure === "bad-request" ? badRequest(message) : new LlmStreamError(message, "transient");
}

function badRequest(message: string): Error {
  return withServiceBody(Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message } }, message, new Headers()));
}

function errorType(error: SDKAssistantMessageError | undefined): string {
  switch (error) {
    case "rate_limit": return "rate_limit_error";
    case "overloaded": return "overloaded_error";
    case "invalid_request": return "invalid_request_error";
    case "authentication_failed": return "authentication_error";
    case "server_error": return "api_error";
    default: return "error";
  }
}
