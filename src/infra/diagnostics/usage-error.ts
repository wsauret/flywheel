/** What a command prints when it refuses its arguments: the reason, then the
 *  command that prints the help. The help itself is often longer than a
 *  terminal, so printing it here would push the reason off the screen. */
export function usageError(reason: string, command: string): string {
  return `${reason}\nRun '${command} --help' for usage.`
}
