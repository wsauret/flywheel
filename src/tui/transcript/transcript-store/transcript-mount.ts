import { createEffect, createMemo, on, onCleanup, untrack } from "solid-js"
import { snapshotSeeded, type MountedTranscript, type OutputTranscriptCache, type TranscriptMount } from "./output-transcript-cache-types.js"

/** How a mounted surface keeps the transcript of the session it shows
 *  resident and current; `TranscriptResidency.mount` states the contract.
 *  Creates its effects under the caller's Solid owner. */
export function mountTranscript(
  transcripts: Pick<OutputTranscriptCache, "retain" | "open" | "ensure" | "refresh" | "bindSession" | "view" | "streamingOutputChars">,
  session: TranscriptMount,
): MountedTranscript {
  const { sessionId } = session
  const view = transcripts.bindSession(sessionId)
  createEffect(() => {
    const id = sessionId()
    if (!id) return
    const retention = transcripts.retain(id)
    let mounted = true
    onCleanup(() => {
      mounted = false
      retention.release()
    })
    const failed = (cause: unknown) => { if (mounted) session.onFailure(id, cause) }
    untrack(() => { void transcripts.open(id).catch(failed) })
    // A rebase can cancel the very first page. The replacement tail needs
    // its own fill, but each page that extends it keeps the same generation.
    const generation = createMemo(() => {
      const snapshot = view.visibleRange()
      return snapshotSeeded(snapshot) ? snapshot?.generation : undefined
    })
    createEffect(on(generation, current => {
      if (current === undefined || view.visibleRange()?.window.hasAfter) return
      void session.hydrateToHead(id, () => mounted && untrack(sessionId) === id && untrack(generation) === current).catch(failed)
    }))
  })

  createEffect(() => {
    const id = sessionId()
    if (id && session.live()) untrack(() => { transcripts.ensure(id) })
  })

  let reactivationBaseline: { id: string; wasActive: boolean } | undefined
  createEffect(() => {
    const id = sessionId()
    if (!id) { reactivationBaseline = undefined; return }
    const isActive = session.lifecycleActive()
    const wasActive = reactivationBaseline?.id === id ? reactivationBaseline.wasActive : isActive
    reactivationBaseline = { id, wasActive: isActive }
    if (wasActive !== isActive && isActive) untrack(() => { void transcripts.refresh(id) })
  })

  const bound = <T>(read: (id: string) => T | undefined) => (): T | undefined => {
    const id = sessionId()
    return id ? read(id) : undefined
  }
  return {
    view: {
      ...view,
      // A failed jump is the surface's to report, like a failed first read. A
      // block jump that ends without its block resident read nothing usable:
      // the read failed, came back unavailable, or missed the block.
      loadAround: async (target) => {
        const id = untrack(sessionId)
        await view.loadAround(target)
        if (!id || typeof target === "string" || !("blockIndex" in target) || target.signal.aborted) return
        const window = view.visibleRange()?.window
        if (window && target.blockIndex >= (window.startBlockIndex ?? Infinity) && target.blockIndex <= (window.endBlockIndex ?? -1)) return
        session.onFailure(id, new Error("Could not read that part of the transcript."))
      },
    },
    outputView: bound(transcripts.view),
    streamingOutputChars: bound(transcripts.streamingOutputChars),
    retry: () => {
      const id = untrack(sessionId)
      if (id) void transcripts.open(id).catch((cause: unknown) => { if (untrack(sessionId) === id) session.onFailure(id, cause) })
    },
  }
}
