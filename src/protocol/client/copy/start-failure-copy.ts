import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { startRefusalOf, type ServeStartRefusal } from "../../runtime/serve-handshake.js"
import { attachRefusal } from "../runtime/connection-failures.js"
import { startRefusalCopy } from "../runtime/copy/runtime-fault-copy.js"

/** A refused start as one paragraph, for a command, which shows no notice and
 *  offers no action: the words that every client shows. Only a terminal can
 *  take a person's word that a killed holder ended, so the text names it, unless
 *  the holder is known to run. */
export function startRefusalText(refusal: ServeStartRefusal): string {
  const { title, remedy } = startRefusalCopy(refusal, "installed")
  const killed = refusal.kind === "open-on-another-system" && !refusal.running ? " If it was killed, open the project in a terminal, which can confirm that it ended." : ""
  return `${title} ${remedy}${killed}`
}

/** What a command prints when the account service or its project failed it:
 *  the words that every client shows for a refused start, wherever the
 *  transport wrapped the refusal, and otherwise the error's own message. */
export function projectFailureText(error: unknown): string {
  const refusal = attachRefusal(error)?.refusal ?? startRefusalOf(error)
  return refusal === undefined ? errorMessage(error) : startRefusalText(refusal)
}
