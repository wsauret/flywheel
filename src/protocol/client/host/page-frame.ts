/** The isolation of a page that an agent made, wherever a client shows it
 *  (PI-REMOTE-059). The page is untrusted: it runs its own scripts, in an
 *  origin of its own, and reaches neither the client nor storage.
 *
 *  Three parts hold together. The frame's `sandbox` gives the page an opaque
 *  origin and no popups, forms, or top navigation. `PAGE_FRAME_POLICY` refuses
 *  its requests. The document around the frame refuses every navigation of it,
 *  because a page could also send data in the address that it moves to.
 *
 *  The page is not cut off from the network. No policy covers these channels,
 *  so a hostile page can still send out what it holds itself:
 *  - Connections without a request. For a refused navigation, and for a hint
 *    such as `preconnect`, the browser still connects to the host, which
 *    discloses a host name that the page chose.
 *  - WebRTC, from a frame that the page makes inside itself. */

/** The one sandbox permission. With `allow-same-origin` the page could read the client. */
export const PAGE_FRAME_SANDBOX = "allow-scripts"

/** Everything is inline or `data:`, as the page is one file. */
export const PAGE_FRAME_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'"

/** Where the local listener serves `PAGE_FRAME_DOCUMENT`. The local client's
 *  own policy refuses inline script, and a `srcdoc` frame inherits that policy,
 *  so there the page needs a document around it with a policy of its own. */
export const PAGE_FRAME_PATH = "/page-frame"

/** Runs before the page. It takes WebRTC from the page's own window only, which
 *  is no boundary: a frame inside the page has it again. A link that leads out
 *  would replace the page with the browser's refusal, and in a `srcdoc`
 *  document an anchor does too, because it resolves against the address around
 *  it. So a link moves only inside the page. */
const PRELUDE = `<script>
delete window.RTCPeerConnection
delete window.webkitRTCPeerConnection
addEventListener("click", (event) => {
  const link = event.composedPath().find((node) => node instanceof Element && node.matches("a[href], area[href]"))
  if (!link || event.defaultPrevented) return
  event.preventDefault()
  const href = link.getAttribute("href")
  if (href.startsWith("#")) location.hash = href
})
document.currentScript.remove()
</script>`

/** The `srcdoc` document of `page`, with its policy. */
export const framedPage = (page: string): string => `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PAGE_FRAME_POLICY}">${PRELUDE}${page}`

/** The document that the local listener serves. It shows the `framedPage` that
 *  the client sends in a frame of its own and stays around it, because its
 *  policy, which admits no frame address, is what refuses the page's
 *  navigations. The client's policy admits this origin and so cannot. The page
 *  sees the client's color scheme only through this document. */
export const PAGE_FRAME_DOCUMENT = `<!doctype html><meta charset="utf-8"><style>
:root { color-scheme: light dark }
body { margin: 0 }
iframe { display: block; width: 100%; height: 100vh; border: 0 }
</style><body><script>
addEventListener("message", (event) => {
  if (event.source !== parent) return
  const frame = document.createElement("iframe")
  frame.setAttribute("sandbox", "${PAGE_FRAME_SANDBOX}")
  frame.srcdoc = event.data
  document.body.append(frame)
})
</script>`
