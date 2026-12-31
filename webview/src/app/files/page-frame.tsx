import { framedPage, PAGE_FRAME_SANDBOX } from "../../../../src/protocol/client/host/page-frame.js"

/** Refuses every navigation of a frame of this document. The hosted page's own
 *  policy leaves frames open, so a page could send data in the address that it
 *  moves itself to. The browser can still connect to the refused host, as
 *  `page-frame.ts` of the protocol states. A policy only ever adds to the ones in force, and the
 *  client shows no other frame. */
function forbidFrameNavigation(page: Document): void {
  const policy = "frame-src 'none'"
  if ([...page.head.querySelectorAll("meta")].some((meta) => meta.content === policy)) return
  const meta = page.createElement("meta")
  meta.httpEquiv = "Content-Security-Policy"
  meta.content = policy
  page.head.append(meta)
}

/** An HTML file as an isolated page that runs its own scripts. `source` is the
 *  address of `PAGE_FRAME_DOCUMENT`, from a host whose own policy refuses
 *  inline script. */
export function PageFrame(props: { readonly html: string; readonly label: string; readonly source: string | undefined }) {
  const { source } = props
  if (source === undefined) {
    forbidFrameNavigation(document)
    return <iframe class="page-frame" title={props.label} sandbox={PAGE_FRAME_SANDBOX} srcdoc={framedPage(props.html)} />
  }
  let sent = false
  return <iframe class="page-frame" title={props.label} sandbox={PAGE_FRAME_SANDBOX} src={source} onLoad={(event) => {
    // The served document adds a frame for each message.
    if (sent) return
    sent = true
    // The frame's origin is opaque, so no narrower target can name it.
    event.currentTarget.contentWindow?.postMessage(framedPage(props.html), "*")
  }} />
}
