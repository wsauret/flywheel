/** The lane of the page that sent this request, null for a legacy socket
 *  without a lane, or undefined for a request outside the socket endpoint. */
export function socketLane(url: URL): string | null | undefined {
  if (url.pathname === "/socket") return url.searchParams.get("lane")
  if (url.pathname.startsWith("/socket/")) return url.pathname.slice("/socket/".length)
  return undefined
}

/** Whether a browser page may open the runtime's WebSocket: only a page the
 *  runtime itself served, which is the one origin `served` names. A loopback
 *  page on any other port is another program on this machine, and it has no
 *  more claim on this runtime than a page from another site; the token is the
 *  second lock, this is the first. `Origin` is a browser-set header, so a
 *  non-browser client on the loopback is refused here and admitted nowhere. */
export function isServedOrigin(originHeader: string | null, served: string): boolean {
  const trimmed = originHeader?.trim() ?? ""
  if (!trimmed || trimmed === "null") return false
  try {
    return new URL(trimmed).origin === new URL(served).origin
  } catch {
    return false
  }
}

/** Whether a request names the exact host and port of `served`. A page can point its own name at the loopback
 *  address, and its requests then name that host, although the browser calls them same-origin. */
export function isServedHost(headers: Headers, served: string): boolean {
  return headers.get("Host") === new URL(served).host
}
