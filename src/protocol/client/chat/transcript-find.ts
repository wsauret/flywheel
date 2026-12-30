import { TRANSCRIPT_FIND_LIMIT } from "../../transcript/transcript-find.js"
import { createReadRetry } from "../runtime/background-reads.js"
import { explainedByConnection } from "../runtime/connection-failures.js"
import type { TranscriptFindMatch, TranscriptFindRequest, TranscriptFindResult } from "../../transcript/transcript-protocol-types.js"

interface Search {
  readonly sessionId: string
  readonly request: Omit<TranscriptFindRequest, "fromBlockIndex" | "beforeBlockIndex">
}

export interface FindPage extends TranscriptFindResult {
  readonly cursor?: number
  /** The page answers the search before this one, whose own scan still runs. Draw it, but count and step nothing on it. */
  readonly earlier?: true
}

const sameWords = (a: Search["request"], b: Search["request"]) => a.pattern === b.pattern && a.regex === b.regex && a.matchCase === b.matchCase

/** One whole-transcript reader per open bar. A replacement invalidates earlier
 * replies immediately, but waits for the one worker already running. The page
 * of the search before it stays, marked `earlier`, until the new one answers;
 * a failed first scan clears it, stops, and reports the failure. Output bursts
 * rescan only the unsettled suffix and retain the selected occurrence. A failed
 * rescan keeps the page and reads again by itself (PI-INTERACTION-063). So does
 * any scan that the connection lost: the transcript that the next lane reads
 * calls `outputChanged`. */
export function createTranscriptFind(deps: {
  readonly query: (query: { type: "transcriptFind"; sessionId: string; request: TranscriptFindRequest }) => Promise<TranscriptFindResult>
  readonly publish: (page: FindPage | undefined) => void
  readonly fail: (error: unknown) => void
}) {
  let search: Search | undefined
  let page: FindPage | undefined
  /** The search that `page` answers. */
  let answered: Search | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let wanted = false
  const makeRetry = () => createReadRetry(deps, "transcript find", () => { if (!running) void scan() })
  let retry = makeRetry()

  function publish(next: FindPage | undefined) {
    page = next
    deps.publish(next)
  }

  async function scan(): Promise<void> {
    timer = undefined
    if (running) { wanted = true; return }
    const mine = search
    if (!mine) return
    running = true
    try {
      await retry.read(async () => {})
      if (mine !== search) return
      // The page of an earlier search gives the new scan nothing but the current match of the same words.
      const base = page?.earlier ? undefined : page
      const from = base?.openFromBlockIndex ?? 0
      const read = (fromBlockIndex: number, beforeBlockIndex?: number) => deps.query({
        type: "transcriptFind", sessionId: mine.sessionId,
        request: { ...mine.request, fromBlockIndex, ...(beforeBlockIndex === undefined ? {} : { beforeBlockIndex }) },
      })
      const end = base?.overflowBlockIndex === undefined ? undefined : base.overflowBlockIndex + 1
      let result = await read(from, end)
      if (mine !== search) return
      retry.succeeded()
      // A settled overflow needs only the block count to detect rewinds.
      if (base && page && end !== undefined && from >= end && result.blockCount >= base.blockCount) {
        publish({ ...page, blockCount: result.blockCount })
        return
      }
      let prefix = base?.matches.filter(match => match.blockIndex < from) ?? []
      if (base && result.blockCount >= base.blockCount && end !== undefined && end < result.blockCount && !result.more && prefix.length + result.matches.length <= TRANSCRIPT_FIND_LIMIT) {
        // An edit removed the overflow. Include the previously unseen suffix.
        result = await read(from)
        if (mine !== search) return
      }
      if (base && result.blockCount < base.blockCount) {
        // A rewind invalidates even the previously settled prefix.
        result = await read(0)
        prefix = []
        if (mine !== search) return
      }
      const merged = [...prefix, ...result.matches]
      const overflowBlockIndex = merged[TRANSCRIPT_FIND_LIMIT]?.blockIndex ?? result.overflowBlockIndex
      const matches = merged.slice(0, TRANSCRIPT_FIND_LIMIT)
      const current = page?.cursor === undefined || !answered || !sameWords(answered.request, mine.request) ? undefined : page.matches[page.cursor]
      const index = current === undefined ? -1 : matches.findIndex(match => match.blockId === current.blockId && match.occurrence === current.occurrence)
      answered = mine
      publish({ ...result, matches, overflowBlockIndex, more: result.more || overflowBlockIndex !== undefined, cursor: index < 0 ? undefined : index })
    } catch (error) {
      if (mine !== search) return
      if ((page && !page.earlier) || explainedByConnection(error)) retry.failed(error)
      else {
        cancel()
        publish(undefined)
        deps.fail(error)
      }
    } finally {
      running = false
      if (wanted) { wanted = false; void scan() }
    }
  }

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    wanted = false
    search = undefined
    retry.dispose()
    retry = makeRetry()
  }

  function reset(next?: Search) {
    const held = search !== undefined && search.sessionId === next?.sessionId ? page : undefined
    cancel()
    search = next
    publish(held && { ...held, earlier: true })
    if (next) timer = setTimeout(scan, 150)
  }

  return {
    reset,
    outputChanged() {
      if (!search || timer !== undefined || wanted) return
      timer = setTimeout(scan, 500)
    },
    move(step: 1 | -1): TranscriptFindMatch | undefined {
      if (!page || page.earlier || !page.matches.length) return
      const count = page.matches.length
      const cursor = ((page.cursor ?? (step === 1 ? -1 : 0)) + step + count) % count
      publish({ ...page, cursor })
      return page.matches[cursor]
    },
  }
}
