import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { lostWithLane } from "../../../protocol/client/runtime/connection-failures.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { DraftCache } from "../../components/composer/create-draft-cache.js"
import type { ShellServices } from "../state/shell-state.js"

interface DiscardTransientDeps {
  draftCache: Pick<DraftCache, "hasDraft">
  appService: Pick<RuntimeClient, "dispatch">
  showToast: ShellServices["showToast"]
  closeSessionTab: (sessionId: string) => void
  isTransientSessionTab: (sessionId: string) => boolean
  beginDiscard: ShellServices["beginDiscard"]
}

/** Discard a transient chat session with no transcript content or local draft.
 *  Runtime owns the store/durable checks; the TUI only knows whether it has a
 *  local draft, so it suppresses the request when a draft exists. An empty
 *  tab leaves navigation while the runtime decides, and only a confirmed
 *  removal closes it; any other answer, or a request that fails, returns it
 *  to its place. A request lost with its connection has no known answer, so
 *  the next catalog snapshot decides whether the chat still exists. Durable
 *  cleanup and local tab removal only: the caller owns navigation. */
export async function discardIfTransientForeground(
  deps: DiscardTransientDeps,
  sessionId: string | undefined,
): Promise<void> {
  if (!sessionId || deps.draftCache.hasDraft(sessionId)) return

  const settle = deps.isTransientSessionTab(sessionId) ? deps.beginDiscard(sessionId) : undefined
  let removed = false
  try {
    // A new chat does not await the previous chat's cleanup, so a failure is
    // reported here, as an explicit refusal is. A request lost with its
    // connection is not: the connection's own notice covers a lasting loss.
    const result = await deps.appService.dispatch({ type: "session.discard_transient", sessionId })
      .catch((cause: unknown) => lostWithLane(cause) ? undefined : { ok: false as const, error: errorMessage(cause) })
    if (result === undefined) return
    if (!result.ok) deps.showToast({ message: result.error, variant: "error" })
    else if (result.sessionRemoved && settle) {
      removed = true
      deps.closeSessionTab(sessionId)
    }
  } finally {
    settle?.(removed)
  }
}
