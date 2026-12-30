import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"
import type { AttachedRuntimeClient, FrontendOutputBlock } from "../../../protocol/runtime/app-service-types.js"
import type { HydratedOutputRange, OutputRangeRequest, OutputRangeAnchor } from "../../../protocol/transcript/transcript-protocol-types.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import { currentOf, DELAYED, hold, IDLE, keepEqual, READING, shownOf, type Held, type Reading } from "../../../protocol/runtime/reading.js"
import { coversResidentSpan } from "../../../protocol/client/chat/transcript/transcript-store-paging.js"
import { createReadRetry } from "../../../protocol/client/runtime/background-reads.js"
import { failedReading } from "../../../protocol/client/runtime/connection-failures.js"

/** Joins the lanes that follow a break into one read. */
const LANE_DEBOUNCE_MS = 150
const PREVIEW_MAX_BYTES = 256 * 1024

export type SessionPreviewAppService = Pick<AttachedRuntimeClient, "onLane"> & {
  readonly query: (query: { readonly type: "outputRange"; readonly sessionId: string; readonly request: OutputRangeRequest }) => Promise<HydratedOutputRange>
}
export type SessionPreviewReader = Extract<OutputRangeAnchor, { kind: "residentSpan" }>

/** The chat whose messages are wanted. `id` tells it from a chat with the same session id in another project. */
export interface PreviewSubject {
  readonly id: string
  readonly sessionId: string
  /** Reaches the chat's project. Undefined while a read would start the project. */
  readonly client: (() => SessionPreviewAppService) | undefined
}

/** The newest messages of one chat. */
export interface PreviewMessages {
  readonly sessionId: string
  readonly blocks: readonly FrontendOutputBlock[]
  readonly streamingToolText: Extract<HydratedOutputRange, { readonly kind: "ok" }>["streamingToolText"]
}

interface SessionPreview {
  readonly held: Accessor<Held<PreviewMessages>>
  /** Reads the wanted chat again, as for Retry. It does nothing for a chat without a client. */
  refresh(): Promise<void>
}

/** Reads the newest messages of a chat, and reads them again after a break.
 *  A read writes nothing and does not attach the chat (PI-INTERACTION-282).
 *  The caller names only a chat where the cursor rests. The messages of the chat before stay until the chat's own
 *  arrive. A chat without a client keeps its own messages as delayed and reads nothing. It is idle when it has none. */
export function useSessionPreview(
  selected: Accessor<PreviewSubject | undefined>,
  paneHeight: Accessor<number>,
  laneDebounceMs = LANE_DEBOUNCE_MS,
  reader?: Accessor<SessionPreviewReader | undefined>,
): SessionPreview {
  const subject = createMemo(selected, undefined, {
    equals: (before, after) => before?.id === after?.id && (before?.client === undefined) === (after?.client === undefined),
  })
  const source = createMemo(() => {
    const wanted = subject()
    if (wanted === undefined) return undefined
    const [reading, setReading] = createSignal<Reading<PreviewMessages>>(wanted.client ? READING : DELAYED)
    return { ...wanted, reading, setReading }
  })
  const held = createMemo<Held<PreviewMessages>>((previous) => {
    const asked = source()
    const shows = asked?.client !== undefined || (previous.kind === "ready" && previous.scope === asked?.id)
    return hold(previous, shows ? asked?.id : undefined, asked?.reading() ?? READING)
  }, IDLE)
  let readAgain: (() => Promise<void>) | undefined

  createEffect(on(source, (asked) => {
    if (asked?.client === undefined) return
    const { sessionId, setReading } = asked
    const appService = asked.client()
    let newest = 0
    let first = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof createReadRetry> | undefined

    /** Makes the next read the only one that answers. */
    function begin(): number {
      clearTimeout(timer)
      retry?.dispose()
      retry = undefined
      setReading(READING)
      return ++newest
    }
    async function read(attempt: number): Promise<void> {
      // Another chat's messages can still show, and they never anchor a read of this one.
      const blocks = currentOf(untrack(held))?.value.blocks ?? []
      const anchor: OutputRangeAnchor = blocks.length === 0 ? { kind: "tail" }
        : untrack(() => reader?.()) ?? { kind: "residentSpan", blockIds: blocks.map(blockIdentity), candidates: [] }
      const request = { anchor, maxBlocks: previewRows(untrack(paneHeight)), maxBytes: PREVIEW_MAX_BYTES }
      try {
        const range = await appService.query({ type: "outputRange", sessionId, request })
        if (attempt !== newest) return
        const currentAnchor = anchor.kind === "residentSpan" ? untrack(() => reader?.()) ?? anchor : anchor
        if (range.kind === "unavailable") throw new Error(range.unavailable.message)
        if (currentAnchor.kind === "residentSpan" && !coversResidentSpan(range, currentAnchor)) throw new Error("The messages on screen are not in the answer.")
        const value = keepEqual(shownOf(untrack(held)), { sessionId, blocks: range.blocks, streamingToolText: range.streamingToolText })
        setReading({ kind: "ready", value })
      } catch (cause) {
        if (attempt !== newest) return
        const failure = failedReading(cause)
        setReading(failure)
        if (failure.kind !== "delayed") return
        // A look into another window's project has no lane change to signal
        // that its executor finished starting after the read deadline.
        retry ??= createReadRetry(appService, "session preview", () => { void read(attempt) })
        retry.failed(cause)
      }
    }
    const stopLanes = appService.onLane(() => untrack(() => {
      const attempt = begin()
      if (first) void read(attempt)
      else timer = setTimeout(() => { void read(attempt) }, laneDebounceMs)
      first = false
    }))
    readAgain = () => read(begin())
    onCleanup(() => {
      clearTimeout(timer)
      retry?.dispose()
      stopLanes()
      newest += 1
      readAgain = undefined
    })
  }))

  return { held, refresh: async () => { await readAgain?.() } }
}

function previewRows(height: number): number {
  return Math.max(1, Math.floor(Number.isFinite(height) ? height : 1))
}
