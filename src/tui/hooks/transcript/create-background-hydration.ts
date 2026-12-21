import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { TranscriptPaging } from "../../transcript/transcript-store/output-transcript-cache-types.js"

const log = Log.create({ service: "background-hydration" })

/** Fill a fitting session in bounded pages after its first tail read.
 *
 *  A session past `residentBlockBudget` is left to virtualize + page on demand --
 *  the same budget the viewport's eager gate reads from the same totalBlocks,
 *  so the two decisions never disagree.
 *
 *  Loads go through the cache's `loadPage`; the user's near-edge pager may
 *  request the same older page concurrently. The shared store coalesces those
 *  reads. A per-session guard keeps at most one drain loop running.
 *
 *  Failures are LOGGED, never surfaced as a toast: this is a non-essential
 *  prefetch, and a transient RpcClient socket blip during a tab switch (the
 *  connection reconnects on its own) must not interrupt the user. On error the
 *  loop simply stops - a later re-open re-triggers it - and the user can still
 *  page older history on demand once the connection recovers. */
export function createBackgroundHydration(deps: {
  readonly transcriptCache: TranscriptPaging
  readonly residentBlockBudget: number
}) {
  const draining = new Map<string, () => boolean>()

  async function hydrateToHead(id: string, isForeground: () => boolean): Promise<void> {
    // A mount that returned can start before the old mount's withdrawn page
    // settles. Only the pass that still owns a visible surface blocks a start.
    if (draining.get(id)?.()) return
    draining.set(id, isForeground)
    try {
      let pages = 0
      while (isForeground()) {
        const history = deps.transcriptCache.historyMetadata(id)
        if (!history) return
        if (history.totalBlocks > deps.residentBlockBudget) {
          log.info("background hydration left to virtualization", { sessionId: id, totalBlocks: history.totalBlocks, pages })
          return
        }
        if (!history.window.hasBefore) {
          if (pages > 0) log.info("background hydration reached head", { sessionId: id, pages })
          return
        }
        const result = await deps.transcriptCache.loadPage(id, "older")
        if (result === "skipped") return
        pages += 1
      }
    } catch (err) {
      // Non-essential prefetch: a transient socket blip (e.g. mid tab-switch
      // reconnect) must not toast. Log and stop; a later re-open re-triggers it.
      log.info("background hydration stopped on error", { sessionId: id, error: errorMessage(err) })
    } finally {
      if (draining.get(id) === isForeground) draining.delete(id)
    }
  }

  return { hydrateToHead }
}
