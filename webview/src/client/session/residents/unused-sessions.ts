import { untrack } from "solid-js"

import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { lostWithLane } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import type { TranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { isUntitledSession } from "../../../../../src/protocol/runtime/untitled-session.js"
import type { SessionDrafts } from "../workspace/session-drafts.js"

/** The new sessions that the person has not used, and their end when the
 *  person opens another session (PI-INTERACTION-012). */
export interface UnusedSessions {
  /** What this page knows of `sessionId`. It is `used` with a name, a draft, a
   *  message on its way, or output. It is `unread` while only its transcript
   *  can still show a use, so the runtime alone can tell. */
  use(sessionId: string): "used" | "unread" | "unused"
  /** Asks the runtime to remove a session that the person left without a known
   *  use. The runtime decides: one that the person named, one that holds a message or
   *  a command, and one that another client shows stay (PI-INTERACTION-075).
   *  A failure keeps the session and never rejects. */
  discard(sessionId: string): Promise<void>
  /** Discards a created session that the pane never showed, because the person
   *  left before the runtime answered. A message that waits in it keeps it. */
  unclaimed(sessionId: string): void
  /** Whether the runtime removes or has removed `sessionId` for this page, so
   *  nothing opens it again. */
  discarded(sessionId: string): boolean
}

export function createUnusedSessions(deps: {
  readonly connection: Pick<RuntimeConnection, "dispatch">
  readonly rowOf: (sessionId: string) => SessionRow | undefined
  /** True for the session that the page just created, before its row arrives. */
  readonly created: (sessionId: string) => boolean
  readonly transcript: (sessionId: string) => Pick<TranscriptStore, "status" | "view"> | undefined
  /** How many messages of this page still wait in the session. */
  readonly waiting: (sessionId: string) => number
  readonly drafts: Pick<SessionDrafts, "holds">
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
}): UnusedSessions {
  const discarded = new Set<string>()
  function use(sessionId: string): ReturnType<UnusedSessions["use"]> {
    const row = deps.rowOf(sessionId)
    // A person can name the short title alone.
    const untitled = row === undefined ? deps.created(sessionId) : row.kind === "chat" && isUntitledSession(row.title) && isUntitledSession(row.shortTitle ?? row.title)
    if (!untitled || deps.waiting(sessionId) > 0 || untrack(() => deps.drafts.holds(sessionId))) return "used"
    const transcript = deps.transcript(sessionId)
    if (transcript?.status !== "ready") return "unread"
    return transcript.view.totalBlocks === 0 ? "unused" : "used"
  }
  async function discard(sessionId: string): Promise<void> {
    discarded.add(sessionId)
    try {
      const result = await deps.connection.dispatch({ type: "session.discard_transient", sessionId })
      if (!result.ok) throw new Error(result.error)
      if (result.sessionRemoved !== true) discarded.delete(sessionId)
    } catch (cause) {
      discarded.delete(sessionId)
      if (!lostWithLane(cause)) deps.onDiagnostic?.("an unused session could not be removed", { sessionId, cause })
    }
  }
  return {
    use,
    discard,
    unclaimed(sessionId) { if (deps.waiting(sessionId) === 0) void discard(sessionId) },
    discarded: (sessionId) => discarded.has(sessionId),
  }
}
