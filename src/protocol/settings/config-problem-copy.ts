import type { RuntimeConfigDiagnostic, RuntimeConfigStatusView } from "./runtime-config-protocol-types.js"

/** A configuration status that is not valid, in the words every client shows. The Doctor report names the faults. */
export function configStatusText(status: Exclude<RuntimeConfigStatusView, { readonly kind: "valid" }>): string {
  return status.kind === "malformed" ? `${status.message} Use /doctor to see what to fix.` : status.message
}

/** What one setting's configuration problem means, in the words every client
 *  shows under the setting. An invalid value in a file the runtime rejected
 *  whole does not put the default in force: the runtime keeps the last valid
 *  file, so every other edit in the rejected file waits too. */
export function configProblemText(reason: RuntimeConfigDiagnostic["reason"], status: RuntimeConfigStatusView): string {
  if (reason === "unknown-entry") return "Flywheel does not know every entry here. It skips the unknown ones and keeps them in the file."
  if (reason === "normalized-value") return "Flywheel adjusted this value to one it accepts."
  if (status.kind === "malformed" && status.fallback === "last-valid") return "This value is invalid, so Flywheel kept the last valid file."
  return "This value is invalid, so the default is in force."
}
