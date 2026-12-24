import { answerToCopy } from "../../protocol/client/chat/answer-copy.js"
import { isActiveActivity, type RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import { copyNotice, type Clipboard } from "../terminal/clipboard.js"
import type { ShellServices, ShellSignals } from "../hooks/state/shell-state.js"
import type { TranscriptInView } from "../hooks/transcript/transcript-in-view.js"
import type { SurfaceRequest } from "../commands/command-surfaces.js"

/** Long enough to read where the text went and how to copy one code block. */
const HINT_NOTICE_MS = 6_000

/** The terminal's `copy` surface: copies the last answer of the transcript in
 *  view, an agent's or the chat's, or one of its code blocks, and says where
 *  the text went (PI-INTERACTION-250, PI-INTERACTION-244). */
export function copyAnswerSurface(deps: {
  readonly signals: Pick<ShellSignals, "foregroundId" | "statusView">
  readonly services: Pick<ShellServices, "showToast"> & { readonly transcripts: Pick<ShellServices["transcripts"], "visibleRange"> }
  readonly transcriptInView: Pick<TranscriptInView, "currentAgent">
  readonly client: Pick<RuntimeClient, "query">
  readonly clipboard: Pick<Clipboard, "copy">
}): (request: Pick<SurfaceRequest, "argument">) => Promise<void> {
  const { signals, services } = deps
  return async ({ argument }) => {
    const sessionId = deps.transcriptInView.currentAgent()?.sessionId ?? signals.foregroundId()
    const range = sessionId === undefined ? undefined : services.transcripts.visibleRange(sessionId)
    const found = await answerToCopy({
      sessionId,
      held: range && { blocks: range.blocks, hasBefore: range.window.hasBefore, hasAfter: range.window.hasAfter },
      running: sessionId !== undefined && isActiveActivity(signals.statusView(sessionId)?.activity),
      client: deps.client,
    }, argument)
    if (found.kind === "refused") { services.showToast({ message: found.notice, variant: "warning" }); return }
    const outcome = await deps.clipboard.copy(found.text)
    const notice = copyNotice(outcome, found.subject)
    if (found.hint === undefined || outcome === "nothing") services.showToast(notice)
    else services.showToast({ ...notice, message: `${notice.message}. ${found.hint}`, duration: HINT_NOTICE_MS })
  }
}
