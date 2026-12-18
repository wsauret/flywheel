import { Redacted } from "effect"

/** Bun reports a busy port and a missing loopback family alike. Only a
 *  listener that can take the browser's return prevents us using the other family. */
async function occupied(hostname: string, port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname, port, socket: { data() {} } })
    socket.end()
    return true
  } catch {
    return false
  }
}

/** Listens where this computer's browser will return from a remote login.
 *  Returns undefined if the page has no usable loopback return or its port is busy.
 *  The first matching return delivers the whole address and closes both listeners.
 *  Aborting closes them without delivering an address. */
export async function listenForBrowserReturn(authorizeUri: string, signal: AbortSignal): Promise<{ readonly address: Promise<Redacted.Redacted<string>> } | undefined> {
  const params = URL.parse(authorizeUri)?.searchParams
  const state = params?.get("state")
  const raw = params?.get("redirect_uri") ?? ""
  const redirect = URL.parse(raw)
  if (signal.aborted || !state || redirect?.protocol !== "http:") return
  // URL.port omits an explicit :80. A missing port or port zero cannot select a listener.
  const port = Number(/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(?:[/?#]|$)/i.exec(raw)?.[1])
  if (!port) return
  const hosts = redirect.hostname === "localhost" ? ["127.0.0.1", "::1"]
    : [redirect.hostname === "[::1]" ? "::1" : "127.0.0.1"]
  const servers: ReturnType<typeof Bun.serve>[] = []
  const address = Promise.withResolvers<Redacted.Redacted<string>>()
  const stop = () => {
    for (const server of servers.splice(0)) void server.stop(true)
  }
  const receive = (request: Request): Response => {
    const url = URL.parse(request.url)
    if (servers.length === 0 || url?.pathname !== redirect.pathname) return new Response("Not found", { status: 404 })
    if (url.searchParams.get("state") !== state) {
      return new Response("This address belongs to a different sign-in. Use the latest sign-in page.", { status: 400 })
    }
    signal.removeEventListener("abort", stop)
    for (const server of servers.splice(0)) {
      // Flush the page but do not wait for a browser's spare connection.
      void server.stop()
      setTimeout(() => { void server.stop(true) }, 2_000).unref()
    }
    address.resolve(Redacted.make(request.url))
    return new Response("<!doctype html><title>Flywheel</title><p>Sign-in finishes in Flywheel. You can close this tab.</p>", {
      headers: { "content-type": "text/html", connection: "close" },
    })
  }
  for (const hostname of hosts) {
    try {
      servers.push(Bun.serve({ hostname, port, fetch: receive }))
    } catch {
      if (hosts.length === 1 || await occupied(hostname, port) || signal.aborted) {
        stop()
        return
      }
    }
  }
  if (servers.length === 0) return
  signal.addEventListener("abort", stop, { once: true })
  return { address: address.promise }
}
