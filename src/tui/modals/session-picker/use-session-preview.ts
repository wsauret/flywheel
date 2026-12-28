import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"
import type { AttachedRuntimeClient, FrontendOutputBlock, FrontendToolStreamingText } from "../../../protocol/runtime/app-service-types.js"
import type { HydratedOutputRange, OutputRangeRequest, TranscriptUnavailable, OutputRangeAnchor } from "../../../protocol/transcript/transcript-protocol-types.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import { coversResidentSpan } from "../../../protocol/client/chat/transcript/transcript-store-paging.js"
import { createReadRetry } from "../../../protocol/client/runtime/background-reads.js"
import { RuntimeSilent } from "../../../protocol/client/runtime/connection-failures.js"

/** Joins the lanes that follow a break into one read. */
const LANE_DEBOUNCE_MS = 150
const PREVIEW_MAX_BYTES = 256 * 1024
interface PreviewStreamingToolText {
  [toolUseId: string]: FrontendToolStreamingText
}

const EMPTY_STREAMING_TOOL_TEXT: Readonly<PreviewStreamingToolText> = {}

type SessionPreviewStatus = "idle" | "loading" | "ready" | "unavailable"
export type SessionPreviewAppService = Pick<AttachedRuntimeClient, "onLane"> & {
  readonly query: (query: { readonly type: "outputRange"; readonly sessionId: string; readonly request: OutputRangeRequest }) => Promise<HydratedOutputRange>
}
export type SessionPreviewReader = Extract<OutputRangeAnchor, { kind: "residentSpan" }>

/** The chat whose messages show. `id` tells it from a chat with the same session id in another project. */
export interface PreviewSubject {
  readonly id: string
  readonly sessionId: string
  /** Reaches the chat's project. */
  readonly client: () => SessionPreviewAppService
}

export interface SessionPreviewState {
  readonly status: SessionPreviewStatus
  readonly sessionId?: string
  readonly blocks: readonly FrontendOutputBlock[]
  readonly streamingToolText: Readonly<PreviewStreamingToolText>
  readonly unavailable?: TranscriptUnavailable
}

/** Reads the newest messages of a chat, and reads them again after a break.
 *  A read writes nothing and does not attach the chat (PI-INTERACTION-282).
 *  The caller names only a chat where the cursor rests. */
export function useSessionPreview(
  selected: Accessor<PreviewSubject | undefined>,
  paneHeight: Accessor<number>,
  laneDebounceMs = LANE_DEBOUNCE_MS,
  reader?: Accessor<SessionPreviewReader | undefined>,
): Accessor<SessionPreviewState> {
  const [preview, setPreview] = createSignal<SessionPreviewState>({ status: "idle", blocks: [], streamingToolText: EMPTY_STREAMING_TOOL_TEXT })
  let token = 0
  const subject = createMemo(selected, undefined, { equals: (before, after) => before?.id === after?.id })

  createEffect(on(subject, (shown) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof createReadRetry> | undefined
    let stopLanes = (): void => {}
    setPreview({ status: shown ? "loading" : "idle", sessionId: shown?.sessionId, blocks: [], streamingToolText: EMPTY_STREAMING_TOOL_TEXT })

    onCleanup(() => {
      if (timer) clearTimeout(timer)
      retry?.dispose()
      stopLanes()
      token += 1
    })
    if (!shown) return
    const { sessionId } = shown

    function follow(appService: SessionPreviewAppService): () => void {
      let first = true
      return appService.onLane(() => untrack(() => {
        const requestToken = ++token
        retry?.dispose()
        retry = undefined
        if (timer) clearTimeout(timer)
        timer = undefined
        setPreview(current => ({ ...current, status: "loading", unavailable: undefined }))
        if (first) read(appService, requestToken)
        else timer = setTimeout(() => { timer = undefined; read(appService, requestToken) }, laneDebounceMs)
        first = false
      }))
    }
    function read(appService: SessionPreviewAppService, requestToken: number): void {
      const current = untrack(preview)
      const anchor: OutputRangeAnchor = current.blocks.length === 0 ? { kind: "tail" }
        : untrack(() => reader?.()) ?? { kind: "residentSpan", blockIds: current.blocks.map(blockIdentity), candidates: [] }
      const request = { anchor, maxBlocks: previewRows(untrack(paneHeight)), maxBytes: PREVIEW_MAX_BYTES }
      void appService.query({ type: "outputRange", sessionId, request }).then((range) => {
        if (token !== requestToken) return
        const currentAnchor = anchor.kind === "residentSpan" ? untrack(() => reader?.()) ?? anchor : anchor
        if (range.kind === "unavailable" || (currentAnchor.kind === "residentSpan" && !coversResidentSpan(range, currentAnchor))) {
          setPreview(held => ({ ...held, status: "unavailable", unavailable: range.kind === "unavailable" ? range.unavailable : undefined }))
          return
        }
        setPreview({ status: "ready", sessionId, blocks: range.blocks, streamingToolText: range.streamingToolText })
      }).catch((cause: unknown) => {
        if (token !== requestToken) return
        // A look into another window's project has no lane change to signal
        // that its executor finished starting after the read deadline.
        if (cause instanceof RuntimeSilent) {
          retry ??= createReadRetry(appService, "session preview", () => read(appService, requestToken))
          retry.failed(cause)
          return
        }
        setPreview(held => ({ ...held, status: "unavailable" }))
      })
    }
    stopLanes = follow(shown.client())
  }))

  return preview
}

function previewRows(height: number): number {
  return Math.max(1, Math.floor(Number.isFinite(height) ? height : 1))
}
