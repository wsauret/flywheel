import { redactSecretsWork } from "../../../../infra/redact-secrets.js"

/** The bytes that one step decodes, which take far less than one task slice. */
const STEP_BYTES = 256 * 1024
const QUOTE = 0x22
const ESCAPED = new Map([["n", "\n"], ["r", "\r"], ["t", "\t"], ["b", "\b"], ["f", "\f"]])

function* holdsSecretText(text: string): Generator<void, boolean> {
  return (yield* redactSecretsWork(text)) !== text
}

/** Whether the JSON document in `bytes` holds a recognized credential, in steps for a document of many megabytes. The
 *  check reads the escapes of its strings, because an escape can hide a credential. No credential pattern matches across
 *  the quotes between two strings, and a private key whose lines are separate strings is still found.
 *  @yields {void} After each step. */
export function* jsonHoldsSecretWork(bytes: Uint8Array): Generator<void, boolean> {
  const decoder = new TextDecoder()
  const parts: string[] = []
  for (let start = 0; start < bytes.byteLength;) {
    // A quote ends a string or the escape of a quote, so no escape and no character goes across the cut after it.
    const quote = bytes.indexOf(QUOTE, start + STEP_BYTES)
    const end = quote < 0 ? bytes.byteLength : quote + 1
    parts.push(decoder.decode(bytes.subarray(start, end)).replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_escape, code: string | undefined, letter: string) =>
      code === undefined ? ESCAPED.get(letter) ?? letter : String.fromCharCode(Number.parseInt(code, 16))))
    start = end
    yield
  }
  return yield* holdsSecretText(parts.join(""))
}

/** Whether bytes that a script reads as data hold a recognized credential as text.
 *  @yields {void} After each step. */
export function* dataHoldsSecretWork(bytes: Uint8Array): Generator<void, boolean> {
  const decoder = new TextDecoder()
  const parts: string[] = []
  for (let start = 0; start < bytes.byteLength; start += STEP_BYTES) {
    parts.push(decoder.decode(bytes.subarray(start, start + STEP_BYTES), { stream: true }))
    yield
  }
  return yield* holdsSecretText(parts.join(""))
}
