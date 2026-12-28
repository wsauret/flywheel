import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { durationMs } from "../../../../infra/diagnostics/operation-log.js";
import type { UnlandedWork } from "../../../../infra/substrate/file-mutations/unlanded-work.js";
import { awaitWithAbortSignal, mergeAbortSignals } from "../../../../infra/timing/abort.js";
import type { LandingPurpose, WorkCopy } from "./execution-environment.js";

const log = Log.create({ service: "work-landing" });

/** Lands the changes in `copy` and records the outcome. A landing that throws did not land. Rejects only when `signal`
 *  aborts, and then the changes stay in the copy. */
export async function landWork(copy: WorkCopy, purpose: LandingPurpose, sessionId: string, signal?: AbortSignal) {
  const startedAt = performance.now();
  // The two calls differ in their type only: a pause and an end get no refusal.
  const landing = await awaitWithAbortSignal(purpose === "handoff" || purpose === "child" ? copy.land(purpose, signal) : copy.land(purpose, signal), signal).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    return { kind: "unlanded", work: { reason: errorMessage(error), ...copy.kept() } } as const;
  });
  log.info("work landing settled", { sessionId, purpose, outcome: landing.kind, durationMs: durationMs(startedAt) });
  return landing;
}

/** The longest that a pause or an end waits for its landing. A landing takes seconds, also for large changes, so a longer
 *  one has stopped. */
const STOP_LANDING_MINUTES = 2;

/** Lands the changes of an agent whose turn stopped, and answers what did not land. It waits a bounded time, also for a
 *  landing that hangs, and never rejects. An abort of `leave` ends the wait at once: a later landing brings the changes. */
export async function landAtStop(copy: WorkCopy, purpose: "pause" | "end", sessionId: string, leave?: AbortSignal): Promise<UnlandedWork | undefined> {
  try {
    const landing = await landWork(copy, purpose, sessionId, mergeAbortSignals(leave, AbortSignal.timeout(STOP_LANDING_MINUTES * 60_000)));
    return landing.kind === "unlanded" ? landing.work : undefined;
  } catch {
    if (leave?.aborted) return undefined;
    log.warn("work landing was cut at its time limit", { sessionId, purpose, minutes: STOP_LANDING_MINUTES });
    return { reason: `they did not land within ${STOP_LANDING_MINUTES} minutes`, ...copy.kept() };
  }
}
