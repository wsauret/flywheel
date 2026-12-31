import { PAGE_FRAME_POLICY, PAGE_FRAME_SANDBOX } from "../../../../protocol/client/host/page-frame.js"

/** The one policy for every document and asset the loopback listener serves.
 *  The page is one bundled script and one stylesheet from the same origin, and
 *  only the starting page admits its own nonce-bound inline poller. `connect-src 'self'` covers
 *  the `/socket` upgrade: CSP3 matches a `ws:` URL on the same host and port
 *  to `'self'`, so no scheme wildcard is needed and none is granted.
 *  `frame-src 'self'` admits `PAGE_FRAME_DOCUMENT`. The agent's page is in a
 *  frame inside that document, whose own policy refuses its navigations. */
function buildControlUiCspHeader(nonce?: string): string {
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'self'",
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

/** The headers of `PAGE_FRAME_DOCUMENT`, which the frame of an agent's page
 *  inside it inherits. They keep its origin opaque also when a person opens its address directly. */
export function pageFrameHeaders(): Headers {
  const headers = applyControlUiSecurityHeaders(new Headers())
  headers.set("X-Frame-Options", "SAMEORIGIN")
  headers.set("Content-Security-Policy", `sandbox ${PAGE_FRAME_SANDBOX}; ${PAGE_FRAME_POLICY}; frame-ancestors 'self'`)
  headers.set("Referrer-Policy", "no-referrer")
  return headers
}
