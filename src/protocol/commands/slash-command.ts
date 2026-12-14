// The runtime usage store and both clients admit the same tokens.
const SLASH_COMMAND_PATTERN = /^\/([a-z][\w.-]*(?::[a-z][\w.-]*)?)(?:\s+([\s\S]+))?$/i

/** The lowercased command token of a slash invocation, or undefined when the
 *  text is not a slash command. */
export function slashCommandToken(text: string): string | undefined {
  return SLASH_COMMAND_PATTERN.exec(text)?.[1]?.toLowerCase()
}

/** Parse a submitted slash line. Fold only the token and unwrap a single
 *  pair of double quotes around the entire argument, including newlines. */
export function parseSlashCommand(text: string) {
  const match = SLASH_COMMAND_PATTERN.exec(text.trim())
  const name = match?.[1]?.toLowerCase()
  if (name === undefined) return undefined
  return { name, args: match?.[2]?.replace(/^"([\s\S]*)"$/, "$1") }
}

/** Named workflow launches retired. Remove this notice after 2027-04-30. */
export function retiredWorkflowCommandRefusal(name: string): string | undefined {
  return /^workflow:/i.test(name) ? `Unknown command "/${name}". Ask the chat to write and launch a workflow.` : undefined
}
