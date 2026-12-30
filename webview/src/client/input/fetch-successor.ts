/** How long a server may send nothing before a fetch of the successor ends.
 *  The relay gives a machine 15 s for each chunk, so its own answer comes first. */
const SUCCESSOR_SILENCE_MS = 20_000
/** A deadline that runs this much late was held up by the suspension of the
 *  page, in which nothing could arrive either. A busy page delays it less. */
const SUSPENDED_MS = 2_000

/** Fetches one whole file of the successor client. The deadline is on silence
 *  and not on the total time, so a slow link that still delivers succeeds. The
 *  time in which the page was suspended is not silence. It calls `progress`
 *  each time something arrives, and rejects on a refusal, on silence, and when
 *  `signal` aborts. */
export async function fetchSuccessor(url: string | URL, init: Pick<RequestInit, "cache">, signal: AbortSignal, progress: () => void = () => {}): Promise<{ readonly url: string; readonly body: Blob }> {
  const silence = new AbortController()
  let deadline: ReturnType<typeof setTimeout> | undefined
  const listen = () => {
    clearTimeout(deadline)
    const due = Date.now() + SUCCESSOR_SILENCE_MS
    deadline = setTimeout(() => {
      if (Date.now() - due >= SUSPENDED_MS) listen()
      else silence.abort(new Error("The successor client stopped arriving"))
    }, SUCCESSOR_SILENCE_MS)
  }
  listen()
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.any([signal, silence.signal]) })
    if (!response.ok || !response.body) throw new Error(`The successor client is unavailable (${response.status})`)
    const chunks: Uint8Array<ArrayBuffer>[] = []
    const reader = response.body.getReader()
    for (;;) {
      listen()
      progress()
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    return { url: response.url, body: new Blob(chunks) }
  } finally {
    clearTimeout(deadline)
  }
}
