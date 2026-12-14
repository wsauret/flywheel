import { TRANSCRIPT_FIND_LIMIT } from "../../transcript/transcript-find.js"
import type { TranscriptFindMatch, TranscriptFindRequest, TranscriptFindResult } from "../../transcript/transcript-protocol-types.js"

interface Search {
  readonly sessionId: string
  readonly request: Omit<TranscriptFindRequest, "fromBlockIndex" | "beforeBlockIndex">
}

export interface FindPage extends TranscriptFindResult {
  readonly cursor?: number
}

/** One whole-transcript reader per open bar. A replacement invalidates earlier
 * replies immediately, but waits for the one worker already running. Output
 * bursts rescan only the unsettled suffix and retain the selected occurrence. */
export function createTranscriptFind(deps: {
  readonly query: (query: { type: "transcriptFind"; sessionId: string; request: TranscriptFindRequest }) => Promise<TranscriptFindResult>
  readonly publish: (page: FindPage | undefined) => void
  readonly fail: (error: unknown) => void
}) {
  let search: Search | undefined
  let page: FindPage | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let wanted = false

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
    const from = page?.openFromBlockIndex ?? 0
    try {
      const read = (fromBlockIndex: number, beforeBlockIndex?: number) => deps.query({
        type: "transcriptFind", sessionId: mine.sessionId,
        request: { ...mine.request, fromBlockIndex, ...(beforeBlockIndex === undefined ? {} : { beforeBlockIndex }) },
      })
      const end = page?.overflowBlockIndex === undefined ? undefined : page.overflowBlockIndex + 1
      let result = await read(from, end)
      if (mine !== search) return
      // A settled overflow needs only the block count to detect rewinds.
      if (page && end !== undefined && from >= end && result.blockCount >= page.blockCount) {
        publish({ ...page, blockCount: result.blockCount })
        return
      }
      let prefix = page?.matches.filter(match => match.blockIndex < from) ?? []
      if (page && result.blockCount >= page.blockCount && end !== undefined && end < result.blockCount && !result.more && prefix.length + result.matches.length <= TRANSCRIPT_FIND_LIMIT) {
        // An edit removed the overflow. Include the previously unseen suffix.
        result = await read(from)
        if (mine !== search) return
      }
      if (page && result.blockCount < page.blockCount) {
        // A rewind invalidates even the previously settled prefix.
        result = await read(0)
        prefix = []
        if (mine !== search) return
      }
      const merged = [...prefix, ...result.matches]
      const overflowBlockIndex = merged[TRANSCRIPT_FIND_LIMIT]?.blockIndex ?? result.overflowBlockIndex
      const matches = merged.slice(0, TRANSCRIPT_FIND_LIMIT)
      const current = page?.cursor === undefined ? undefined : page.matches[page.cursor]
      const index = current === undefined ? -1 : matches.findIndex(match => match.blockId === current.blockId && match.occurrence === current.occurrence)
      publish({ ...result, matches, overflowBlockIndex, more: result.more || overflowBlockIndex !== undefined, cursor: index < 0 ? undefined : index })
    } catch (error) {
      if (mine === search) {
        cancel()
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
  }

  function reset(next?: Search) {
    cancel()
    search = next
    publish(undefined)
    if (next) timer = setTimeout(scan, 150)
  }

  return {
    reset,
    outputChanged() {
      if (!search || timer !== undefined || wanted) return
      timer = setTimeout(scan, 500)
    },
    move(step: 1 | -1): TranscriptFindMatch | undefined {
      if (!page || !page.matches.length) return
      const count = page.matches.length
      const cursor = ((page.cursor ?? (step === 1 ? -1 : 0)) + step + count) % count
      publish({ ...page, cursor })
      return page.matches[cursor]
    },
  }
}
