import type { LoadDirection, LoadPageResult, TranscriptPaging } from "../../../transcript/transcript-store/output-transcript-cache-types.js"

export interface ForegroundOutputPager {
  /** Starts one page toward `direction` unless the foreground session already
   *  loads one, and answers the read it started. That read rejects with the
   *  failure that onFailure has reported. A call that started nothing answers
   *  undefined. */
  readonly pageForegroundOutput: (direction: LoadDirection) => Promise<LoadPageResult> | undefined
}

/** Loads one page per session at a time. Edge observations are frame-local:
 * after a read lands, only a fresh frame can request another page. Failures
 * release the session and are reported through onFailure. */
export function createForegroundOutputPager(deps: {
  readonly foregroundId: () => string | undefined
  readonly transcriptCache: Pick<TranscriptPaging, "loadPage">
  readonly onFailure: (sessionId: string, cause: unknown) => void
}): ForegroundOutputPager {
  const inFlight = new Set<string>()

  function pageForegroundOutput(direction: LoadDirection): Promise<LoadPageResult> | undefined {
    const id = deps.foregroundId()
    if (!id || inFlight.has(id)) return undefined
    inFlight.add(id)
    const page = deps.transcriptCache.loadPage(id, direction)
    void page
      .catch((cause: unknown) => {
        deps.onFailure(id, cause)
      })
      .finally(() => { inFlight.delete(id) })
    return page
  }

  return { pageForegroundOutput }
}
