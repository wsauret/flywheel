/** How long a server may send nothing before a fetch of the successor ends.
 *  The relay gives a machine 15 s for each chunk, so its own answer comes first. */
const SUCCESSOR_SILENCE_MS = 20_000

/** Fetches one whole file of the successor client. The deadline is on silence
 *  and not on the total time, so a slow link that still delivers succeeds. It
 *  rejects on a refusal, on silence, and when `signal` aborts. */
export async function fetchSuccessor(url: string | URL, init: Pick<RequestInit, "cache">, signal: AbortSignal): Promise<{ readonly url: string; readonly body: Blob }> {
  const silence = new AbortController()
  let deadline: ReturnType<typeof setTimeout> | undefined
  const heard = () => {
    clearTimeout(deadline)
    deadline = setTimeout(() => silence.abort(new Error("The successor client stopped arriving")), SUCCESSOR_SILENCE_MS)
  }
  heard()
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.any([signal, silence.signal]) })
    if (!response.ok || !response.body) throw new Error(`The successor client is unavailable (${response.status})`)
    const chunks: Uint8Array<ArrayBuffer>[] = []
    const reader = response.body.getReader()
    for (;;) {
      heard()
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    return { url: response.url, body: new Blob(chunks) }
  } finally {
    clearTimeout(deadline)
  }
}
