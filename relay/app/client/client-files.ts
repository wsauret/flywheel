import type { ClientFiles } from "../../../src/protocol/modules/remote/kept-client.js"

/** Downloads one client build's phone shell, whole, before any of it runs. A
 *  script element cannot report progress or be called back, so a slow link and
 *  a dead one would look the same, and a script that arrived late could still
 *  mount. */

export interface ClientDownloadEffects {
  fetch(url: string, signal: AbortSignal): Promise<Response>
  /** Aborted when the page gives the download up. */
  readonly signal: AbortSignal
  /** Called when a request starts and each time bytes arrive. A throw ends
   *  the download. */
  progress(): void
}

/** The relay answered that it has no such client file, or no machine that
 *  serves it now. */
class NotServed extends Error {}

async function download(url: string, signal: AbortSignal, effects: ClientDownloadEffects): Promise<string> {
  effects.progress()
  const response = await effects.fetch(url, signal)
  effects.progress()
  if (response.status === 404 || response.status === 503) throw new NotServed(url)
  if (!response.ok || !response.body) throw new Error(`the relay answered ${response.status} for ${url}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    effects.progress()
    text += decoder.decode(value, { stream: true })
  }
}

/** The files under `base`, or undefined when the relay answers that it cannot
 *  serve this client. Rejects when a request fails or breaks off. */
export async function downloadClient(base: string, effects: ClientDownloadEffects): Promise<ClientFiles | undefined> {
  const requests = new AbortController()
  const abandon = () => requests.abort()
  effects.signal.addEventListener("abort", abandon, { once: true })
  try {
    const [script, style] = await Promise.all(["webview.js", "webview.css"].map((file) => download(`${base}/${file}`, requests.signal, effects)))
    if (script === undefined || style === undefined) throw new Error("a client has a script and a style sheet")
    return { script, style }
  } catch (cause) {
    if (cause instanceof NotServed) return undefined
    throw cause
  } finally {
    effects.signal.removeEventListener("abort", abandon)
    // One file that failed ends the other.
    abandon()
  }
}