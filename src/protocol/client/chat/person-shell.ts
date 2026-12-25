import type { ToolEntry } from "../../../infra/substrate/events/output-blocks.js"

/** Return the literal command after the mode prefix, or undefined for a message. */
export function personShellCommand(text: string): string | undefined {
  return text.startsWith("! ") ? text.slice(2) : undefined
}

/** What a client says when the request to run a command fails without an answer: the command may already run, so nothing sends it again. */
export const UNCONFIRMED_SHELL_COMMAND = "Could not confirm the command. Check the transcript before running it again."

/** A launch can reach a client before live status. Only a recorded result proves it ended. */
export function personShellStatus(tool: Pick<ToolEntry, "personShell" | "exitCode" | "endedAt">, running: boolean): string {
  const outcome = tool.personShell?.outcome
  if (outcome === "stopped" || outcome === "cancelled") return "Stopped"
  if (tool.exitCode !== undefined) return `Exit ${tool.exitCode}`
  if (outcome === "failed") return "Failed"
  if (outcome === "completed" || tool.endedAt !== undefined) return "Ended"
  return running ? "Running" : "Status unknown"
}
