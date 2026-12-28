/** The one policy for every document and asset the loopback listener serves.
 *  The page is one bundled script and one stylesheet from the same origin, and
 *  only the starting page admits its own nonce-bound inline poller. `connect-src 'self'` covers
 *  the `/socket` upgrade: CSP3 matches a `ws:` URL on the same host and port
 *  to `'self'`, so no scheme wildcard is needed and none is granted. */
function buildControlUiCspHeader(nonce?: string): string {
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self'",
    "worker-src 'self'",
    "connect-src 'self'",
  ].join("; ")
}

/** Applies browser security headers to every Control UI response. */
export function applyControlUiSecurityHeaders(headers: Headers, nonce?: string): Headers {
  headers.set("X-Frame-Options", "DENY")
  headers.set("Content-Security-Policy", buildControlUiCspHeader(nonce))
  headers.set("X-Content-Type-Options", "nosniff")
  // Same-origin destinations learn no more than they served, and every other
  // origin learns nothing.
  headers.set("Referrer-Policy", "same-origin")
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-write=(self)")
  return headers
}
