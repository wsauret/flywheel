import type { FrontendOutputBlock, FrontendToolEntry, FrontendToolStreamingText } from "../../../runtime/app-service-types.js"
import type { HydratedOutputBlockBody } from "../../../transcript/transcript-protocol-types.js"
import type { RuntimePosition } from "../../../runtime/runtime-ui-protocol-types.js"
import type { Unanswered } from "../../../runtime/reading.js"

/** The transcript contract a client reads: the resident window the store
 *  publishes, the slots a delta rewrote, and the reader position the client
 *  reports back. The store and its paging, evidence, and render helpers all
 *  share it, so it sits below them. */

/** A block's full body as this client holds it. With `newer`, it is what the block showed before a change whose text the
 *  wire left out: draw it, but never as the final result, and still ask for the body of the block. */
export interface ResidentBody extends HydratedOutputBlockBody {
  readonly newer?: Unanswered
}

export interface TranscriptView {
  /** Highest output cursor whose covered bytes are installed in this attached
   *  resident tail. Null means the current window cannot prove live coverage. */
  readonly appliedOutputPosition: RuntimePosition | null
  readonly blocks: readonly FrontendOutputBlock[]
  readonly streamingToolText: { readonly [toolUseId: string]: FrontendToolStreamingText }
  /** Full bodies fetched on demand, keyed by block id.
   *
   *  The wire truncates a tool body to a preview and states the loss in
   *  `contentOmittedLines` / `invocationBodyOmittedBytes`. A view that renders
   *  the preview and ignores those values tells the reader that a 20-line
   *  excerpt is the whole body.
   *
   *  A tool block that changes and leaves out text that was on screen keeps
   *  that text here, marked `newer`, until its own body is read. */
  readonly bodies: { readonly [blockId: string]: ResidentBody }
  /** Children fetched for an agent group, by group block id. */
  readonly groups: { readonly [groupBlockId: string]: { readonly children: readonly FrontendToolEntry[]; readonly total: number } }
  /** Children reads in flight or failed, by group block id, so a client can
   *  show a group as loading or say why its rows did not arrive. */
  readonly groupRequests: { readonly [groupBlockId: string]: GroupRequestState }
  /** Absolute index of `blocks[0]`, or null when nothing is resident. */
  readonly startBlockIndex: number | null
  readonly totalBlocks: number
  readonly visibleMessageCount: number
  /** The session's streamed character count. Like `visibleMessageCount`, it
   *  follows the live end while the window is detached from it. */
  readonly streamingOutputChars: number
  readonly hasBefore: boolean
  /** Whether the resident window still reaches the live end of the transcript.
   *  Paging far enough back detaches it, because the window is bounded. */
  readonly atTail: boolean
  /** Set while detached and the transcript holds output past the window's end:
   *  output the runtime produced since, or the live end the bound trimmed. It is
   *  the one signal a client reads to page newer or offer a way back, since a
   *  detached window's `totalBlocks` does not follow live output. */
  readonly hasNewer: boolean
  /** The token of the latest read this window descends from: range-snapshot
   *  provenance, never coordinate authority. Null for a live (runner-held)
   *  window. */
  readonly consistencyToken: string | null
}

type GroupRequestState = { readonly kind: "loading" } | { readonly kind: "failed"; readonly message: string }

export type TranscriptStatus = "idle" | "loading" | "ready" | "unavailable" | "recovery-failed"

/** One block slot the non-structural delta path rewrote, so a client's
 *  reactive projection can update that slot alone. `appendedText` is the new
 *  suffix for a pure append and empty otherwise. */
export interface BlockReplacement {
  readonly localIndex: number
  readonly prior: FrontendOutputBlock | undefined
  readonly next: FrontendOutputBlock
  readonly appendedText: string
}

export interface TranscriptReader {
  readonly following: boolean
  readonly blockIds: readonly string[]
  /** The measured edges of the local scroll buffer, which paging and trimming
   *  keep. Recovery keeps the whole resident window, so it does not read them. */
  readonly nearby?: readonly string[]
}
