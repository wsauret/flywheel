import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { setInterval } from "node:timers/promises";
import { Schema } from "effect";
import { listDebugLogFiles, resolveDebugLogDirectory } from "../../src/infra/diagnostics/debug-log.js";
import { errnoCode } from "../../src/infra/platform/files/system-error.js";
import { ProviderErrorDiagnosticSchema, type ProviderErrorDiagnostic } from "../../src/infra/providers/llm/errors/provider-error-diagnostic.js";
import { classifyProviderFailure, getRetryAfterMs } from "../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { projectStateDir } from "../../src/infra/platform/files/project-state-directory.js";

export interface GuidanceThrottle {
  readonly kind: "throttled" | "quota";
  readonly retry_after_s: number | null;
}

const Recovery = Schema.Struct({
  type: Schema.Literal("agent.unattended.recovery"), sessionId: Schema.String, ts: Schema.Number,
  payload: Schema.Struct({
    caller: Schema.Literals(["chat", "subagent", "workflow-agent"]), runId: Schema.String, failure: Schema.String,
    decision: Schema.Literals(["wait", "fail", "interrupted", "recheck", "restart"]),
    hold: Schema.optionalKey(Schema.Literals(["recheck", "rate_limit", "usage_limit"])),
    delayMs: Schema.optionalKey(Schema.Number), resetsAtMs: Schema.optionalKey(Schema.Number),
  }),
});
const decodeRecovery = Schema.decodeUnknownOption(Schema.fromJsonString(Recovery));
type RecoveryRecord = typeof Recovery.Type;

const Activity = Schema.Struct({
  type: Schema.Literals(["model.requested", "model.response_received", "chat.turn.stopped"]), sessionId: Schema.String, timestamp: Schema.Number,
  payload: Schema.Struct({
    requestId: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.Struct({ diagnostic: Schema.optionalKey(Schema.Unknown) })),
  }),
});
const decodeActivity = Schema.decodeUnknownOption(Schema.fromJsonString(Activity));
const decodeDiagnostic = Schema.decodeUnknownOption(ProviderErrorDiagnosticSchema);

function latestActivity(events: string, sessionId: string, started: number, includeStop = false): typeof Activity.Type | undefined {
  let latest: typeof Activity.Type | undefined;
  let requestedId: string | undefined;
  for (const line of events.split("\n")) {
    if (!line) continue;
    const row = decodeActivity(line);
    if (row._tag === "None" || row.value.sessionId !== sessionId || row.value.timestamp < started) continue;
    const event = row.value;
    if (event.type === "chat.turn.stopped" && !includeStop) continue;
    if (event.type === "model.requested") requestedId = event.payload.requestId;
    if (event.type === "model.response_received" && requestedId !== undefined && requestedId !== event.payload.requestId) continue;
    latest = event;
  }
  return latest;
}

function providerLimit(input: unknown): GuidanceThrottle | undefined {
  const diagnostic = decodeDiagnostic(input);
  if (diagnostic._tag === "None") return;
  // The audit stores the SDK's cause chain, with response headers flattened into JSON.
  const causes: ProviderErrorDiagnostic[] = [];
  for (let cause: ProviderErrorDiagnostic | undefined = diagnostic.value; cause !== undefined; cause = cause.cause) causes.push(cause);
  const typed = causes.map(cause => ({ cause, headers: new Headers(cause.headers) }));
  if (typed.some(({ headers }) => headers.get("x-should-retry") === "false")) return;
  for (const { cause, headers } of typed) {
    if (cause.name === "QuotaExhaustedError") return { kind: "quota", retry_after_s: null };
    if (cause.name === "ModelAccessRefusedError" || cause.name === "ProviderRequestValidationError") return;
    const tag = cause.kind === undefined
      ? classifyProviderFailure(Object.assign(new Error(cause.message), cause, { headers }))._tag
      : cause.kind === "rate_limit" ? "RateLimitFailure" : undefined;
    if (tag === "UnknownProviderFailure") continue;
    if (tag === "QuotaExhaustedFailure") return { kind: "quota", retry_after_s: null };
    if (tag !== "RateLimitFailure") return;
    const delay = cause.retryDelayMs ?? getRetryAfterMs({ headers }) ?? typed.map(getRetryAfterMs).find(ms => ms !== undefined);
    return { kind: "throttled", retry_after_s: delay === undefined ? null : Math.max(0, delay / 1000) };
  }
}

/** Classifies only the latest request in the terminal session of the current prompt. */
export function terminalProviderLimit(events: string, sessionId: string, started: number): GuidanceThrottle | undefined {
  const latest = latestActivity(events, sessionId, started);
  if (latest?.type === "model.response_received") return providerLimit(latest.payload.error?.diagnostic);
}

function resetOf(row: RecoveryRecord): number | undefined {
  const { resetsAtMs, delayMs } = row.payload;
  return resetsAtMs ?? (delayMs === undefined ? undefined : row.ts + delayMs);
}

function withTrialLogs<T>(projectRoot: string, read: (paths: string[]) => T): T {
  const dir = resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) });
  if (process.platform !== "linux") return read(listDebugLogFiles(dir));
  // Anchor each component to its open parent. A subject can replace .flywheel or log with a link.
  const descriptors: number[] = [];
  let path = projectRoot;
  try {
    for (const component of ["", ...relative(projectRoot, dir).split("/")]) {
      try {
        descriptors.push(openSync(join(path, component), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW));
      } catch (error) {
        const code = errnoCode(error);
        if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return read([]);
        throw error;
      }
      path = `/proc/self/fd/${descriptors.at(-1)}`;
    }
    return read(listDebugLogFiles(path));
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor);
  }
}

/** The runtime owns in-place retries. Inspect only new typed holds, and confirm
 * ownership and freshness before releasing the benchmark cell. The reader runs
 * as the subject, so the controller never opens a subject-controlled database. */
export async function watchGuidanceCapacity(projectRoot: string, signal: AbortSignal,
  inspect: (sessionId: string, signal: AbortSignal) => Promise<{ readonly owned: boolean; readonly events: string }>, pollMs = 500): Promise<GuidanceThrottle | undefined> {
  const offsets = withTrialLogs(projectRoot, paths => new Map(paths.map(path => [basename(path), lstatSync(path).size])));
  const pending = new Map<string, RecoveryRecord>();
  const started = Date.now();
  const readNewDecisions = () => withTrialLogs(projectRoot, paths => {
    for (const path of paths) {
      // Read only complete new records. A resumed prompt shares its predecessor's log directory.
      const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      let lines: string;
      try {
        const name = basename(path);
        const offset = offsets.get(name) ?? 0;
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.size <= offset) continue;
        const bytes = Buffer.alloc(stat.size - offset);
        const end = bytes.subarray(0, readSync(descriptor, bytes, 0, bytes.length, offset)).lastIndexOf(10) + 1;
        offsets.set(name, offset + end);
        lines = bytes.toString("utf8", 0, end);
      } finally {
        closeSync(descriptor);
      }
      for (const line of lines.split("\n")) {
        if (!line.includes("agent.unattended.recovery")) continue;
        const row = decodeRecovery(line);
        if (row._tag === "None" || row.value.ts < started) continue;
        const { sessionId: id, payload } = row.value;
        const current = pending.get(id);
        if (current && row.value.ts < current.ts) continue;
        if (payload.decision === "wait" && payload.failure === "api_error" && payload.hold !== undefined) pending.set(id, row.value);
        else if (current?.payload.runId === payload.runId) pending.delete(id);
      }
    }
  });
  try {
    // A directory watch can omit appends to an existing log. Follow byte offsets instead.
    for await (const _tick of setInterval(pollMs, undefined, { signal })) {
      readNewDecisions();
      // The freshness check below can add new holds. Leave those for the next tick.
      const holds = [...pending];
      for (const [id, row] of holds) {
        if (pending.get(id) !== row) continue;
        const reset = resetOf(row);
        if (reset === undefined || reset <= Date.now()) { pending.delete(id); continue; }
        const { owned, events } = await inspect(id, signal);
        readNewDecisions();
        if (pending.get(id) !== row) continue;
        pending.delete(id);
        const now = Date.now();
        if (!owned || signal.aborted || reset <= now) continue;
        const latest = latestActivity(events, id, started, true);
        if (latest && latest.timestamp > row.ts) continue;
        if (latest?.type === "chat.turn.stopped" && latest.timestamp === row.ts) continue;
        const { hold, resetsAtMs } = row.payload;
        const limit = hold === "recheck" ? providerLimit(latest?.payload.error?.diagnostic) : {
          kind: hold === "rate_limit" ? "throttled" : "quota",
          retry_after_s: resetsAtMs === undefined ? null : (resetsAtMs - now) / 1000,
        } as const;
        if (limit) return limit;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
