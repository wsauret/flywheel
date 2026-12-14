import { redactSecrets } from "../../../infra/redact-secrets.js"

/** Adds only submitted words to device history, newest first. Never persist
 *  recognized credentials, including a partial private key in a paste. */
export function rememberPrompt(entries: readonly string[], submitted: string): readonly string[] {
  const text = submitted.trim()
  if (!text || entries[0] === text || redactSecrets(text, { completeness: "prefix" }) !== text) return entries
  return [text, ...entries.slice(0, 499)]
}
