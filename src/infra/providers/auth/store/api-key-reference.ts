/** What a stored API key names in place of a key: the command that prints it, or the environment variable that holds
 *  it. A reference has a meaning only on this machine, so no reader may send or copy one as if it were a key. */
export type ApiKeyReference =
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "variable"; readonly name: string }

/** A variable name that every POSIX shell accepts, and nothing after it, so a key that only holds or starts with a
 *  dollar sign, such as `sk-$abc` or `$abc-1`, stays a key. The name is safe to put into a shell command unquoted. */
const VARIABLE_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/

/** The reference that a stored API key is, or undefined for a key that is itself the secret. */
export function apiKeyReference(key: string): ApiKeyReference | undefined {
  if (key.startsWith("!")) return { kind: "command", command: key.slice(1) }
  const name = VARIABLE_REFERENCE.exec(key)?.[1]
  return name === undefined ? undefined : { kind: "variable", name }
}
