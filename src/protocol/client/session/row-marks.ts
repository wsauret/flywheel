import type { AccountFeedChat } from "../../rpc/account-feed.js"
import type { StoppedChat } from "../../session/unread-protocol-types.js"

/** The one mark at the start of a session row, on every client. What the
 *  session needs comes first, then that its agent works, then the pin. A
 *  session at rest has none. */
export type RowMark = "question" | "stopped" | "failed" | "working" | "pinned"

/** `working` is the client's own spinner, so it has no glyph here. */
export const ROW_MARK_GLYPHS = { question: "?", stopped: "✓", failed: "!", pinned: "★" } as const satisfies { readonly [mark in Exclude<RowMark, "working">]: string }

/** The words that a screen reader says for each mark. */
export const ROW_MARK_LABELS = { question: "Waits for your answer", stopped: "Finished", failed: "Error", working: "Working", pinned: "Pinned" } as const satisfies { readonly [mark in RowMark]: string }

/** Tabs and list rows distinguish a final answer from an error or refusal. */
export function stopMark({ ending }: Pick<StoppedChat, "ending">): "stopped" | "failed" {
  return ending.kind === "completed" ? "stopped" : "failed"
}

export function rowMark(row: {
  readonly question: boolean
  readonly stopped: Pick<StoppedChat, "ending"> | undefined
  readonly error: boolean
  readonly working: boolean
  readonly pinned: boolean
}): RowMark | undefined {
  if (row.question) return "question"
  if (row.stopped) return stopMark(row.stopped)
  if (row.error) return "failed"
  return row.working ? "working" : row.pinned ? "pinned" : undefined
}

/** Unread messages exclude stopped chats. A question already calls for
 *  attention, but a live error can coexist with unread messages. */
export const showsUnread = (unread: boolean, mark: RowMark | undefined): boolean => unread && mark !== "question"

type Failure = Extract<StoppedChat["ending"], { readonly kind: "failed" }>["failure"]

/** The words for each way a run fails. */
const FAILURE_WORDS = {
  local_persistence_error: "This session could not be saved",
  context_overflow: "The conversation is too long for the model",
  output_overflow: "The answer was too long for the model",
  api_error: "The provider returned an error",
  model_unavailable: "The model is not available",
  transient_disconnect: "The connection to the provider dropped",
  stream_stalled: "The provider stopped answering",
  api_overloaded: "The provider is overloaded",
} as const satisfies { readonly [kind in Failure]: string }

/** What a stopped session stopped with: the first line of its final message,
 *  or the words for its error. None for a final message with no text. */
export function stopWords({ ending, firstLine }: Pick<NonNullable<AccountFeedChat["stopped"]>, "ending" | "firstLine">): string | undefined {
  if (ending.kind === "failed") return FAILURE_WORDS[ending.failure]
  if (ending.kind === "refused") return "The provider refused the conversation"
  return firstLine || undefined
}
