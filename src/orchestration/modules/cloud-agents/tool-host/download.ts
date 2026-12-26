import { createHash } from "node:crypto"

const DOWNLOAD_MS = 300_000

/** Gets the file at an address that expires, and proves that it is the one that was sent.
 *  @throws {Error} With `what` as the name of the file. The address can hold a signature, so no error names it. */
export async function download({ address, sha256 }: { readonly address: string; readonly sha256: string }, what: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(address, { signal: AbortSignal.timeout(DOWNLOAD_MS) }).catch(() => undefined)
  if (!response?.ok) throw new Error(`${what} could not be downloaded: ${response ? `status ${response.status}` : "no answer"}.`)
  const bytes = await response.bytes()
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`${what} did not arrive as it was sent.`)
  return bytes
}
