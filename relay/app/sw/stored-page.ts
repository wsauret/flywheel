/** The hosted page as the phone last received it, which opens the app while the
 *  page's host is slow or silent. The document and its `bootstrap.js` are one
 *  version in one entry. The document names its script by content hash
 *  (`build.ts`). The worker keeps a version only when the script has those
 *  bytes, and a kept document runs with the script kept beside it. */

const PAGE = "flywheel-page"
const ENTRY = "/stored-page"
/** How long an opening waits for the host before the kept page opens it: a
 *  healthy host answers well within it, and a person barely notices it. The
 *  same limit ends the wait for storage that does not answer. */
const WAIT_MS = 1_500

interface PageVersion {
  readonly document: string
  readonly script: string
}

/** What a document of the hosted page states: its own build and the hash of its
 *  script. Undefined for any other document. The document's text cannot stand
 *  for its build, because the host's edge adds a script that differs in each
 *  response. */
function statedIn(document: string): { readonly build: string; readonly script: string } | undefined {
  const build = /<html[^>]* data-build="([0-9a-f]{64})"/.exec(document)?.[1]
  const script = /src="\/bootstrap\.js\?v=([0-9a-f]{64})"/.exec(document)?.[1]
  return build === undefined || script === undefined ? undefined : { build, script }
}

const after = (ms: number) => new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), ms) })

const answer = (body: string, type: string) => new Response(body, { headers: { "content-type": `${type}; charset=utf-8` } })

async function keptVersion(): Promise<PageVersion | undefined> {
  const kept: unknown = await (await (await caches.open(PAGE)).match(ENTRY))?.json()
  if (typeof kept !== "object" || kept === null || !("document" in kept) || typeof kept.document !== "string" || !("script" in kept) || typeof kept.script !== "string") return undefined
  return { document: kept.document, script: kept.script }
}

interface HostScript {
  readonly response: Response
  readonly text: string
  /** Whether these are the bytes that the hash names. */
  readonly exact: boolean
}

/** The host's script for a hash. It can be another version's while a deploy
 *  spreads. */
async function hostScript(hash: string): Promise<HostScript> {
  const response = await fetch(`/bootstrap.js?v=${hash}`)
  const bytes = await response.clone().arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  const exact = response.ok && [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("") === hash
  return { response, text: new TextDecoder().decode(bytes), exact }
}

export function createStoredPage() {
  /** The host's scripts of this opening by hash, so that the page and the
   *  keeping of its version share one download. */
  const fromHost = new Map<string, Promise<HostScript>>()
  /** The version that opened the page, when the kept one did. A newer version
   *  can take its entry before its script is asked for. */
  let openedKept: PageVersion | undefined

  function script(hash: string): Promise<HostScript> {
    const known = fromHost.get(hash)
    if (known) return known
    const fetched = hostScript(hash)
    fromHost.set(hash, fetched)
    fetched.catch(() => fromHost.delete(hash))
    return fetched
  }

  /** Keeps the version of a document that the host answered with, once its
   *  script has arrived whole. */
  async function keep(document: string): Promise<void> {
    const stated = statedIn(document)
    if (stated === undefined) return
    const kept = await keptVersion()
    if (kept !== undefined && statedIn(kept.document)?.build === stated.build) return
    const { text, exact } = await script(stated.script)
    if (!exact) return
    const version: PageVersion = { document, script: text }
    await (await caches.open(PAGE)).put(ENTRY, Response.json(version))
  }

  async function keptDocument(): Promise<Response> {
    const kept = await Promise.race([keptVersion(), after(WAIT_MS)])
    if (kept === undefined || statedIn(kept.document) === undefined) throw new Error("no page is kept")
    openedKept = kept
    return answer(kept.document, "text/html")
  }

  return {
    /** Answers a navigation to the page: from the host when its whole document
     *  arrives in time, else from the kept version. With none kept, the host's
     *  answer goes to the page as it arrives. */
    open(event: FetchEvent): void {
      // A try before this one can have left a request that iOS froze.
      fromHost.clear()
      openedKept = undefined
      // Past the HTTP cache: when iOS reopens a page it ended, the request asks
      // for the document of that time, whose script may be nowhere any more.
      const host = fetch(event.request.url, { cache: "no-store" })
      // Headers alone prove nothing: a link can die inside the document.
      const whole = host.then(async (response) => {
        if (!response.ok) throw new Error(`the page's host answered ${response.status}`)
        return { response, document: await response.clone().text() }
      })
      // Also after the kept version opened, so the next opening has the new one.
      event.waitUntil(whole.then(({ document }) => keep(document)).catch(() => {}))
      const waited = Promise.race([whole.catch(() => {}), after(WAIT_MS)])
      const fallback = keptDocument().then((kept) => waited.then(() => kept), () => host)
      event.respondWith(Promise.any([whole.then(({ response }) => response), fallback]))
    },
    /** Answers the request for the script that a document names. The host's
     *  script runs whatever its bytes are, as it would without this worker, so
     *  a host that alters it cannot lock the page out. It is only not kept. */
    async script(hash: string): Promise<Response> {
      const kept = openedKept ?? (fromHost.has(hash) ? undefined : await Promise.race([keptVersion().catch(() => undefined), after(WAIT_MS)]))
      if (kept !== undefined && statedIn(kept.document)?.script === hash) return answer(kept.script, "text/javascript")
      return (await script(hash)).response.clone()
    },
    /** Keeps the host's page when none is kept: the page that installed this
     *  worker loaded without it. */
    async keepFirst(): Promise<void> {
      if (await keptVersion() !== undefined) return
      const response = await fetch("/", { cache: "no-store" })
      if (response.ok) await keep(await response.text())
    },
  }
}
