import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { terminalProviderLimit, watchGuidanceCapacity } from "../../../bench/chat-ab/guidance-capacity.js";
import { formatDebugLogLine, resolveDebugLogDirectory } from "../../../src/infra/diagnostics/debug-log.js";
import type { ProviderErrorDiagnostic } from "../../../src/infra/providers/llm/errors/provider-error-diagnostic.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js";

const ROOT = "root";
const temporary = temporaryDirectories();
/** The time after which a watcher that found nothing gives up, so that only a failure reaches it. */
const WATCH_LIMIT_MS = 15_000;

describe("guidance capacity", () => {
  test("only a terminal root response in the current prompt can explain a capacity recheck", () => {
    const response = (cause: Partial<ProviderErrorDiagnostic>, sessionId = ROOT) => JSON.stringify({
      type: "model.response_received", sessionId, timestamp: 200, payload: {
        requestId: "request", error: { diagnostic: { name: "ProviderAttemptFailure", message: "failure", cause: { message: "failure", ...cause } } },
      },
    });
    const throttle = { kind: "rate_limit", retryDelayMs: 1700 };
    const earlier = response(throttle);
    expect(terminalProviderLimit(earlier, ROOT, 100)).toEqual({ kind: "throttled", retry_after_s: 1.7 });
    expect(terminalProviderLimit(response({ name: "QuotaExhaustedError" }), ROOT, 100)).toEqual({ kind: "quota", retry_after_s: null });
    expect(terminalProviderLimit(earlier, ROOT, 201)).toBeUndefined();
    expect(terminalProviderLimit(response(throttle, "child"), ROOT, 100)).toBeUndefined();
    expect(terminalProviderLimit(response({ message: "rate_limit", name: "ApiError" }), ROOT, 100)).toBeUndefined();
    expect(terminalProviderLimit(`${earlier}\n${response({ kind: "overload" })}`, ROOT, 100)).toBeUndefined();
    expect(terminalProviderLimit(`${earlier}\n${JSON.stringify({ type: "model.response_received", sessionId: ROOT, timestamp: 210, payload: { outcome: "ok" } })}`, ROOT, 100)).toBeUndefined();
    const headers = { "retry-after": "25" };
    expect(terminalProviderLimit(response({ status: 429, headers }), ROOT, 100)).toEqual({ kind: "throttled", retry_after_s: 25 });
    expect(terminalProviderLimit(response({ status: 429, code: "rate_limit_exceeded", headers }), ROOT, 100)).toEqual({ kind: "throttled", retry_after_s: 25 });
    expect(terminalProviderLimit(response({ type: "rate_limit_exceeded", headers }), ROOT, 100)).toEqual({ kind: "throttled", retry_after_s: 25 });
    expect(terminalProviderLimit(response({ kind: "rate_limit", cause: { message: "failure", status: 429, headers: { ...headers, "retry-after-ms": "1750" } } }), ROOT, 100))
      .toEqual({ kind: "throttled", retry_after_s: 1.75 });
    expect(terminalProviderLimit(response({ status: 429, code: "insufficient_quota", headers }), ROOT, 100)).toEqual({ kind: "quota", retry_after_s: null });
    expect(terminalProviderLimit(response({ status: 429, headers: { ...headers, "x-should-retry": "false" } }), ROOT, 100)).toBeUndefined();
    expect(terminalProviderLimit(response({ status: 503, headers }), ROOT, 100)).toBeUndefined();
    const next = JSON.stringify({ type: "model.requested", sessionId: ROOT, timestamp: 200, payload: { requestId: "new-request" } });
    expect(terminalProviderLimit(`${next}\n${earlier}`, ROOT, 100)).toBeUndefined();
  });

  test("watches only a current hold in the trial's launch tree", async () => {
    const directory = temporary("guidance-capacity-");
    const log = resolveDebugLogDirectory({ stateDir: projectStateDir(directory) });
    await mkdir(log, { recursive: true });
    const path = join(log, "recovery.jsonl");
    const append = (sessionId: string, caller: string, reset: number, hold = "usage_limit") => formatDebugLogLine({
      type: "agent.unattended.recovery", sessionId, payload: { caller, runId: sessionId, failure: "api_error",
        decision: "wait", hold, resetsAtMs: reset, delayMs: reset - Date.now() },
    });
    const reads: string[] = [];
    const watcher = watchGuidanceCapacity(directory, AbortSignal.timeout(WATCH_LIMIT_MS), async id => {
      reads.push(id);
      return {
        owned: id !== "unrelated",
        events: id === "outage" ? JSON.stringify({
          type: "model.response_received", timestamp: responseAt, sessionId: id,
          payload: { error: { diagnostic: { message: "failure", status: 503 } } },
        }) : "",
      };
    }, 1);
    const responseAt = Date.now();
    const future = Date.now() + 60_000;
    await writeFile(path, [
      append(ROOT, "chat", Date.now() - 10, "rate_limit"),
      append("unrelated", "subagent", future),
      append("outage", "workflow-agent", future, "recheck"),
      append("owned-child", "subagent", future),
    ].join(""));
    expect(await watcher).toMatchObject({ kind: "quota" });
    expect(reads).toEqual(["unrelated", "outage", "owned-child"]);
  });

  test("rechecks an observed hold after reading the session's evidence", async () => {
    const directory = temporary("guidance-recovery-");
    const log = resolveDebugLogDirectory({ stateDir: projectStateDir(directory) });
    await mkdir(log, { recursive: true });
    const path = join(log, "recovery.jsonl");
    const future = Date.now() + 60_000;
    const record = (decision: string) => formatDebugLogLine({
      type: "agent.unattended.recovery", sessionId: ROOT,
      payload: { caller: "chat", runId: ROOT, decision, failure: "api_error", hold: "rate_limit", delayMs: 60_000, resetsAtMs: future },
    })!;
    let inspected = false;
    const stop = new AbortController();
    const watcher = watchGuidanceCapacity(directory, AbortSignal.any([stop.signal, AbortSignal.timeout(WATCH_LIMIT_MS)]), async () => {
      inspected = true;
      await writeFile(path, record("recheck"), { flag: "a" });
      // The watcher decides on the hold right after this answer, and the ticks before the stop find nothing more.
      void Bun.sleep(10).then(() => { stop.abort(); });
      return { owned: true, events: "" };
    }, 1);
    await writeFile(path, record("wait"));
    expect(await watcher).toBeUndefined();
    expect(inspected).toBe(true);
  });
});
