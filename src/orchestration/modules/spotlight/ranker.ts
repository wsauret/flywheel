/**
 * The line ranker on Stencil Spotlight, which every OMP Pass includes. The request itself proves that the pass is
 * valid: no pass, a refusal, a bad reply, or a late one gives no scores, and the shell's own rule then cuts the output.
 */
import { Redacted } from "effect";
import { DebugLog } from "../../../infra/diagnostics/debug-log.js";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { durationMs } from "../../../infra/diagnostics/operation-log.js";
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js";
import { isRecord } from "../../../infra/guards/record.js";
import { usableCredential, type ProviderConnection } from "../../../infra/providers/auth/auth-context.js";
import { readBoundedJson, type JsonValue } from "../../../infra/providers/auth/bounded-json.js";
import { OMP_PASS_V1_BASE } from "../../../infra/providers/llm/access/stencil-cloud.js";
import { ompPassRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { awaitWithAbortSignal, mergeAbortSignals } from "../../../infra/timing/abort.js";
import { getRetryAfterMs } from "../../agent-runtime/llm/stream/provider-failure.js";
import type { LineRanker } from "../../agent-runtime/tools/bash/execution/shell-runtime-types.js";

const SPOTLIGHT_URL = `${OMP_PASS_V1_BASE}/spotlight`;
const SPOTLIGHT_MODEL = "whiskers-latest";
/** The service completes `{intent}` from the request's state, and scores each line as the text after the open backtick. */
const INTENT_PROBE = "To get {intent}, the key line is: `";
const COMMAND_PROBE = "The most important line in this output is: `";
/** The command's result waits at most this long. */
const DEADLINE_MS = 5_000;
const SLOW_MS = 2_500;
/** How long no request follows a failure that names no time. */
const DEFAULT_PAUSE_MS = 60_000;
/** Longer than a pause, so that a pass that stays refused writes one record and then counts. */
const REPEAT_WINDOW_MS = 10 * 60_000;
/** Room for one score of 32 bytes for each byte of the longest ranked output. */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

type RankRequest = Parameters<LineRanker>[0];

/** A non-success answer of the service, with the wait that it stated. */
class SpotlightRefusal extends Error {
  constructor(status: number, readonly retryAfterMs: number | undefined) {
    super(`Stencil Cloud answered ${status}`);
  }
}

function normalizeReply(reply: JsonValue, lineCount: number) {
  const answer = isRecord(reply) && isRecord(reply.answers) ? reply.answers.line : undefined;
  const scores: unknown = isRecord(answer) ? answer.scores : undefined;
  if (!Array.isArray(scores) || scores.length !== lineCount || !scores.every((score): score is number => Number.isFinite(score))) {
    throw new Error("Stencil Cloud sent no score for each line");
  }
  const tokens = isRecord(reply) && isRecord(reply.usage) ? reply.usage.input_tokens : undefined;
  return { scores, ...(typeof tokens === "number" ? { inputTokens: tokens } : {}) };
}

/** Builds the module's rankers. All of them share one record of pauses, so every agent of a project process waits
 *  after one failure. A pause belongs to one key: a person who replaces a refused key gets rankings at once. */
export function createSpotlightRankers({ fetchImpl = fetch, deadlineMs = DEADLINE_MS }: { readonly fetchImpl?: typeof fetch; readonly deadlineMs?: number } = {}): (connection: () => Promise<ProviderConnection | undefined>) => LineRanker {
  /** The end of the pause of each key, by the digest of the key. */
  const pausedUntil = new Map<string, number>();
  const failures = coalesceRepeats<{ readonly sessionId: string; readonly payload: { readonly [field: string]: unknown } }>({
    windowMs: REPEAT_WINDOW_MS,
    first: (_key, { sessionId, payload }) => { DebugLog.record({ type: "spotlight.ranking.settled", sessionId, notable: true, payload }); },
    repeated: (error, { count, windowMs }) => { DebugLog.record({ type: "spotlight.ranking.failed_again", payload: { error, count, windowMs } }); },
  });

  const request = async (key: Redacted.Redacted<string>, { command, summary, lines, sessionKey }: RankRequest, signal: AbortSignal) => {
    const response = await fetchImpl(SPOTLIGHT_URL, {
      method: "POST",
      headers: { ...await ompPassRequestHeaders(sessionKey), authorization: `Bearer ${Redacted.value(key)}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: SPOTLIGHT_MODEL,
        state: summary === undefined ? {} : { intent: summary },
        source: command,
        items: lines,
        questions: { line: { probe: summary === undefined ? COMMAND_PROBE : INTENT_PROBE } },
        thinking: "med",
      }),
      signal,
    });
    if (!response.ok) throw new SpotlightRefusal(response.status, getRetryAfterMs(response));
    return normalizeReply(await readBoundedJson(response, MAX_REPLY_BYTES), lines.length);
  };

  return (connection) => async (input) => {
    const started = performance.now();
    const signal = mergeAbortSignals(input.signal, AbortSignal.timeout(deadlineMs));
    const evidence = () => ({ lines: input.lines.length, bytes: input.lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0), durationMs: durationMs(started) });
    const settled = (outcome: "ranked" | "paused" | "aborted", fields: { readonly [field: string]: unknown } = {}): void => {
      const payload = { outcome, ...evidence(), ...fields };
      DebugLog.record({ type: "spotlight.ranking.settled", sessionId: input.sessionKey, notable: payload.durationMs >= SLOW_MS, payload });
    };
    /** The digest of the key that a request was sent with. */
    let requested: string | undefined;
    try {
      // The first account only: the service's terms forbid a second account that gets around a limit of the first.
      const pass = (await awaitWithAbortSignal(connection(), signal))?.subscriptionCredentials.get("omp_pass")?.[0];
      const credential = pass === undefined ? undefined : await awaitWithAbortSignal(usableCredential(pass.credential), signal);
      if (credential?.type !== "api_key") return undefined;
      const { key } = credential;
      const digest = new Bun.CryptoHasher("sha256").update(Redacted.value(key)).digest("hex");
      if (Date.now() < (pausedUntil.get(digest) ?? 0)) {
        settled("paused");
        return undefined;
      }
      requested = digest;
      const { scores, ...usage } = await awaitWithAbortSignal(request(key, input, signal), signal);
      failures.end();
      settled("ranked", usage);
      return scores;
    } catch (error) {
      if (input.signal?.aborted) {
        settled("aborted");
        return undefined;
      }
      const pauseMs = (error instanceof SpotlightRefusal ? error.retryAfterMs : undefined) ?? DEFAULT_PAUSE_MS;
      // Requests of several agents can fail together, and a later failure never shortens the wait that the service stated.
      if (requested !== undefined) pausedUntil.set(requested, Math.max(pausedUntil.get(requested) ?? 0, Date.now() + pauseMs));
      const reason = errorMessage(error);
      failures.observe(reason, { sessionId: input.sessionKey, payload: { outcome: "failed", ...evidence(), error: reason, ...(requested === undefined ? {} : { pauseMs }) } });
      return undefined;
    }
  };
}
