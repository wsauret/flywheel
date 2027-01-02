import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs, logCompletion } from "../../../infra/diagnostics/operation-log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { awaitWithAbortSignal } from "../../../infra/timing/abort.js"
import { backgroundLauncher, type LauncherScope } from "../../../infra/process-supervisor.js"
import type { ReviewResult } from "../../../protocol/modules/review/index.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import { readableSources } from "./claims.js"
import { fillPushes } from "./fill.js"
import { sameGeneration } from "./generation.js"
import { createReviewFrames } from "./git/frames.js"
import { createGitTotals } from "./git/totals.js"
import type { FrameOptions, Memory } from "./git/trees.js"
import { createReviewOwnership } from "./ownership.js"
import { heldReview } from "./state.js"
import { createReviewTotals } from "./totals.js"

export const reviewService = moduleServiceHandle<ReturnType<typeof createReviewService>>("review")
const log = Log.create({ service: "review" })

/** One project holds all open frames. A client cancels only its own request, not another client's read of the same chat. */
export function createReviewService(services: ModuleProcessServices) {
  const ownership = createReviewOwnership(services)
  const jobs = new Map<string, AbortController>()
  const memory: Memory = new Map()
  const stop = new AbortController()
  const filling = new Map<string, Promise<void>>()
  let frames: ReturnType<typeof createReviewFrames> | undefined
  const gitOptions = (launcher: Pick<LauncherScope, "spawnOwned">): FrameOptions => ({
    reader: services.projectionReader,
    writer: services.eventWriter,
    stateDir: services.directories.stateDir,
    command: ownedCommandRunner(launcher),
    sameGeneration,
    memory,
  })

  /** What the chat did, with the pushes from before Review observed its commands. Those are read once for a chat, when a
   *  client first needs its changes. A failed read is not repeated until the service starts again. */
  async function historyOf(sessionId: string, signal: AbortSignal) {
    const projection = heldReview(services.projectionReader, sessionId)
    let history = await projection.replay()
    if (!history.filled) {
      const fill = filling.get(sessionId) ?? fillPushes({ ...services, ...ownership }, sessionId, stop.signal)
        .catch(() => { if (!stop.signal.aborted) log.warn("review history not filled", { sessionId }) })
      filling.set(sessionId, fill)
      await awaitWithAbortSignal(fill, signal)
      history = await projection.replay()
    }
    return { ...history, sources: await readableSources(services.projectionReader, history.sources) }
  }

  const readTotals = createGitTotals(gitOptions(backgroundLauncher(services.launcher)))
  const totals = createReviewTotals(services, async (sessionId, signal) => {
    // A new chat has no record before its first message, and only a chat owns a branch.
    const session = await services.sessionManager.read(sessionId)
    if (session?.kind !== "chat") return { ok: true, value: { files: 0, additions: 0, deletions: 0 } }
    const { sources, reviewed, points, view } = await historyOf(sessionId, signal)
    signal.throwIfAborted()
    return readTotals(sessionId, sources, { checkpoint: view.checkpoint, reviewed, points }, signal)
  })

  function clear() {
    for (const job of jobs.values()) job.abort()
    jobs.clear()
    memory.clear()
    const closed = frames
    frames = undefined
    return closed?.dispose()
  }
  const off = services.onSelectionChanged(() => {
    ownership.selectionChanged(services.enabled())
    totals.selectionChanged()
    return services.enabled() ? undefined : clear()
  })

  return {
    ownership,
    totals,
    start: totals.start,
    get frames() {
      frames ??= createReviewFrames(gitOptions(services.launcher))
      return frames
    },
    historyOf,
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
      stop.abort()
      await Promise.all(filling.values())
      await clear()
      await off()
      await totals.dispose()
      await ownership.dispose()
    },
  }
}
