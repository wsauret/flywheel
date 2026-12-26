import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { durationMs } from "../../../../infra/diagnostics/operation-log.js";
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import type { LandingPurpose, WorkCopy } from "../../tools/environment/execution-environment.js";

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