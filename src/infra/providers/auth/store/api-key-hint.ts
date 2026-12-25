import { apiKeyReference } from "./api-key-reference.js"

/** Names an API key without showing it. A `!command` reference reads
 *  "!command", a `$NAME` reference reads as that name, and a literal key
 *  shows only its last 4 characters behind a mask. The terminal login prompt
 *  and the stored-key status both use this one form, so a person can match a
 *  key that they entered to a stored key. This module imports only the
 *  reference grammar, so the startup path can load the prompt that uses it
 *  without the auth store. */
export function apiKeyHint(key: string): string {
  const reference = apiKeyReference(key)
  if (reference === undefined) return `••••${key.slice(-4)}`
  return reference.kind === "command" ? "!command" : `$${reference.name}`
}
