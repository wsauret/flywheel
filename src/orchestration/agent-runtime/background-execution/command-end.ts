import { isPersonShellId } from "../../../infra/substrate/person-shell.js"
import { redactDeep, redactSecrets } from "../../../infra/redact-secrets.js"
import { contentEvidence } from "../../../infra/substrate/runtime-facts/content-evidence.js"
import type { CommandCompletion } from "../../session/command-handover.js"
import { commandCompletionText } from "../../session/control/background-work/background-work-notifications.js"
import type { BackgroundWorkResult } from "../../session/control/background-work/background-work-types.js"
import type { CommandEnd } from "../../session/control/saved-work.js"
import { bashCodeModeOutput } from "../tools/bash/bash.js"
import type { TrackedCommand } from "../tools/bash/execution/managed-command.js"
import { heldCallResult } from "../tools/bash/execution/shell-execution.js"

/** The error that a script call gets when a planned replacement cut it and its effect is unknown (ARCH-TOOLS-050). */
export function cutCallText(tool: string): string {
  return `Tool '${tool}' was cut by a restart of the runtime. Its effect may have completed. Check it before you call it again.`
}

/** The end of a command whose exit nobody recorded, as the script call that waited for it gets it. */
export const LOST_COMMAND_END: CommandEnd = { content: cutCallText("bash"), script: "reject" }

/** Only an agent's command owes its conversation a completion (ARCH-RUNTIME-072). */
export function completionOf(command: TrackedCommand, result: BackgroundWorkResult): CommandCompletion | undefined {
  if (isPersonShellId(command.meta.toolUseId)) return undefined
  return { key: command.meta.notificationKey, text: commandCompletionText(command.meta, result) }
}

/** The end of a command as the script call that waited for it gets it, and as the conversation reads it when that script
 *  does not take it. It is redacted as the result of a nested call is, because a saved script holds it in the store
 *  (ARCH-BOUNDARIES-009). */
export async function commandEndOf(command: TrackedCommand, result: BackgroundWorkResult): Promise<CommandEnd> {
  const owed = completionOf(command, result)
  const completion = owed ? { completion: { ...owed, text: redactSecrets(owed.text) } } : {}
  const settled = command.owner === "host" ? await heldCallResult(command) : await command.callResult()
  if (settled === undefined) return { ...LOST_COMMAND_END, ...completion }
  const { fullContent, ...kept } = settled
  // The command's own log holds the whole output, and an agent's command keeps it.
  const encoded = bashCodeModeOutput.encode(fullContent === undefined ? kept : { ...kept, retainedFullContent: { path: command.logPath, ...contentEvidence(fullContent) } })
  // The document is redacted by its values, because JSON escapes can hide a credential from the text redactor.
  return encoded.script === "json"
    ? { content: JSON.stringify(redactDeep(JSON.parse(encoded.content))), script: "json", ...completion }
    : { content: redactSecrets(encoded.content), script: "reject", ...completion }
}
