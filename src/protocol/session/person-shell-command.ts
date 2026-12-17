/** Return a reason not to launch, or undefined for a single nonempty command.
 *  The `bash.run` wire schema and every composer that holds a refused draft
 *  read this one rule, so a client refuses what the runtime would refuse. */
export function personShellProblem(command: string): string | undefined {
  if (command.trim() === "") return "Enter a command."
  if (command.includes("\0")) return "Remove the null character from the command."
  if (/[\r\n\u2028\u2029]/.test(command)) return "Enter a command on one line."
  return undefined
}
