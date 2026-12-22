import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"

/** Settles the child runs that a process that is gone left open, some time after startup.
 *  One record when it settles: at the default level when it changed a
 *  session, and at DEBUG when it found nothing to do, which is every startup
 *  after a clean stop. */
export function queueStartupRecovery(recover: () => Promise<number>, logger: Pick<typeof Log.Default, "info" | "debug">): () => void {
  const timer = setTimeout(() => {
    void (async () => {
      const started = performance.now()
      try {
        const recovered = await recover()
        const fields = { recovered, durationMs: durationMs(started) }
        if (recovered > 0) logger.info("session startup recovery done", fields)
        else logger.debug("session startup recovery done", fields)
      } catch (err) {
        Log.Default.warn("session startup recovery failed (non-fatal)", { error: errorMessage(err), errorDetail: errorDetail(err) })
      }
    })()
  }, 5_000)
  timer.unref()
  return () => clearTimeout(timer)
}
