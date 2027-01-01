import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs, logCompletion } from "../../../infra/diagnostics/operation-log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import type { ReviewResult } from "../../../protocol/modules/review/index.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import { sameGeneration } from "./generation.js"
import { createReviewFrames } from "./git/frames.js"
import { createReviewOwnership } from "./ownership.js"

export const reviewService = moduleServiceHandle<ReturnType<typeof createReviewService>>("review")
const log = Log.create({ service: "review" })

/** One project holds all open frames. A client cancels only its own request, not another client's read of the same chat. */
export function createReviewService(services: ModuleProcessServices) {
  const ownership = createReviewOwnership(services)
  const jobs = new Map<string, AbortController>()
  let frames: ReturnType<typeof createReviewFrames> | undefined

  function clear() {
    for (const job of jobs.values()) job.abort()
    jobs.clear()
    frames = undefined
  }
  const off = services.onSelectionChanged(() => { if (!services.enabled()) clear() })

  return {
    ownership,
    get frames() {
      frames ??= createReviewFrames({
        reader: services.projectionReader,
        writer: services.eventWriter,
        stateDir: services.directories.stateDir,
        command: ownedCommandRunner(services.launcher),
        sameGeneration,
      })
      return frames
    },
    async read<T>(sessionId: string, requestId: string, operation: string, run: (signal: AbortSignal) => Promise<ReviewResult<T>>): Promise<ReviewResult<T>> {
      const key = JSON.stringify([sessionId, requestId])
      jobs.get(key)?.abort()
      const job = new AbortController()
      jobs.set(key, job)
      const start = performance.now()
      try {
        const result = await run(job.signal)
        job.signal.throwIfAborted()
        const timing = { durationMs: durationMs(start), slowMs: 1000 }
        if (result.ok) logCompletion(log, "review read", { sessionId, operation }, timing)
        else log.warn("review read refused", { sessionId, operation, kind: result.kind, durationMs: timing.durationMs })
        return result
      } catch {
        if (job.signal.aborted) {
          log.debug("review read canceled", { sessionId, operation, durationMs: durationMs(start) })
          return { ok: false, kind: "stale", error: "Review canceled." }
        }
        log.warn("review read failed", { sessionId, operation, durationMs: durationMs(start) })
        return { ok: false, kind: "failed", error: "Could not read the changes. Refresh to try again." }
      } finally {
        if (jobs.get(key) === job) jobs.delete(key)
      }
    },
    cancel(sessionId: string, requestId: string) {
      jobs.get(JSON.stringify([sessionId, requestId]))?.abort()
    },
    clear,
    async dispose() {
      clear()
      await off()
      await ownership.dispose()
    },
  }
}
