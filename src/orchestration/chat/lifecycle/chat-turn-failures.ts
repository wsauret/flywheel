import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../infra/redact-secrets.js"
import { turnFailureEntryId } from "../../session/conversation/turn-end-record.js"
import type { OutputSession } from "../../session-store/output-session.js"
import type { ConversationTreeWriterController } from "../tree-writer.js"

const log = Log.create({ service: "chat" })

/** States why a chat's turn failed, live and in the conversation under one
 *  entry id, so the row is there after this process ends (ARCH-PROTOCOL-055). */
export function createChatTurnFailures(deps: { readonly sessionId: string; readonly session: OutputSession; readonly treeWriter: Pick<ConversationTreeWriterController, "commitSystemMessage"> }) {
  const unsaved: { readonly id: string; readonly content: string }[] = []
  return {
    /** Shows the reason at once: the store's own refusal can be the failure. */
    publish(message: string): void {
      const id = turnFailureEntryId()
      const content = redactSecrets(message)
      deps.session.pushSystemMessage(content, Date.now(), { id, level: "error" })
      deps.session.flush()
      unsaved.push({ id, content })
    },
    /** Saves each shown reason. A run calls it once its turn's own messages
     *  are saved, because a display-only entry passes those that still wait. */
    async save(): Promise<void> {
      for (const reason of unsaved.splice(0)) {
        try {
          await deps.treeWriter.commitSystemMessage({ ...reason, displayOnly: true })
        } catch (error) {
          log.warn("the reason of a failed turn was not saved", { sessionId: deps.sessionId, error: errorMessage(error) })
        }
      }
    },
  }
}
