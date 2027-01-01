import { batch, createComputed, createMemo, createSignal, on, untrack, type Accessor } from "solid-js"
import type { SessionDrafts } from "../../../client/session/workspace/session-drafts.js"

/** Which draft of the page's one draft owner a composer shows, and the moves
 *  that its view causes: the draft of a new chat goes to the session that the
 *  runtime created for it, and the draft of a finished child to the chat that
 *  the child's view returns to.
 *
 *  It runs before the render, so the text box and the file chips of a draft
 *  that moves with its view stay as they are. It never selects or focuses. */
export function createComposerSessionDrafts(options: {
  readonly drafts: SessionDrafts
  readonly sessionId: Accessor<string | undefined>
  /** The chat that the shown session's view is over, or undefined while it is unknown. */
  readonly chatSessionId: Accessor<string | undefined>
  readonly created: () => boolean
  /** Whether `sessionId`, the shown session or the one shown before it, takes no more input. */
  readonly finished: (sessionId: string | undefined) => boolean
  /** Whether the shown subagent completed its assignment, or undefined without a current reading. */
  readonly assignmentComplete?: Accessor<boolean | undefined>
  /** Whether `next` is a newer run of the agent of `left`, so the draft goes on with it. */
  readonly continues?: (left: string, next: string) => boolean
  /** The draft of the finished child `source` moved to `chat`. */
  readonly report: (source: string, chat: string) => void
}) {
  const { drafts } = options
  const sessionId = createMemo(options.sessionId)
  const [shown, setShown] = createSignal(untrack(sessionId))
  /** The chat that the view of `shown` is over. */
  let over = untrack(options.chatSessionId)
  const complete = createMemo(() => options.assignmentComplete?.())
  /** Hands the draft of `source`, once it finished, to `chat`. While `chat` is unknown the draft waits. */
  function finish(source: string | undefined, chat: string | undefined): void {
    if (source !== undefined && chat !== undefined && options.finished(source)) drafts.hand(source, chat, () => options.report(source, chat))
  }
  /** Track whether an unfinished assignment has a draft. For a read-only
   *  child, also catch words that arrive after it finished, such as a refused send. */
  const hasDraft = createMemo(() => (complete() === false || options.finished(sessionId())) && drafts.holds(sessionId()))
  createComputed(on([sessionId, options.chatSessionId, hasDraft, complete], ([next, chat, , completed]) => batch(() => {
    const left = shown()
    if (next !== left) {
      if (next === undefined) drafts.openNewChat()
      else if (left === undefined && options.created()) drafts.created(next)
      setShown(next)
      if (left !== undefined && next !== undefined && options.continues?.(left, next)) drafts.hand(left, next)
      // A view that follows its item can move on in the update that finishes
      // the session it leaves.
      finish(left, over)
    }
    over = chat
    if (next !== undefined && completed !== undefined) drafts.observeAssignment(next, completed, chat, options.report)
    finish(next, over)
  })))
  return { /** The session whose draft the composer shows, or undefined for the new chat. */ shown }
}
