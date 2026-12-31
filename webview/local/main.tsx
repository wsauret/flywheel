import { Layer } from "effect"
import { Socket } from "effect/socket"

import { mountClient } from "../src/index.js"
import { PAGE_FRAME_PATH } from "../../src/protocol/client/host/page-frame.js"
import { projectLeft, type RuntimeHealth } from "../../src/protocol/runtime/app-service-types.js"
import { localAccount } from "./account.js"
import { mountHubPicker, showGate } from "./gate.js"
import { localInputStorage } from "./input-scope.js"
import { createAddressFollower, sessionFromPath } from "./route.js"
import { applyTabIdentity, reloadWhenRestoredFromCache } from "./tab.js"
import { consumeLocalBrowserToken, localSocketUrl, reloadOnFreshLink, tokenAdmitted } from "./token.js"
import "./theme.css"

/** The local browser host mounts the shared client against the loopback runtime. */
const root = document.querySelector<HTMLElement>("#root")
if (!root) throw new Error("local browser page has no #root")

if (root.dataset.hub !== undefined) Object.assign(root, { mountPicker: mountHubPicker })
else mountProject(root)

function mountProject(host: HTMLElement): void {
  reloadOnFreshLink(window, location, () => { location.reload() })
  const fragment = new URLSearchParams(location.hash.slice(1))
  const openingTicket = fragment.has("token") ? fragment.get("account") ?? undefined : undefined
  const storedToken = consumeLocalBrowserToken(location, history)
  if (storedToken) {
    void mountLocalClient(host, storedToken, openingTicket)
    // The client disposes on pagehide. Reuse the cached page's lane instead
    // of requesting HTML, which can start a different lane on the same port.
    reloadWhenRestoredFromCache(window, () => { void mountLocalClient(host, storedToken) })
  } else {
    showGate(host, "missing")
  }
}

const PROBE_FIRST_MS = 1_000
const PROBE_MAX_MS = 10_000

async function mountLocalClient(host: HTMLElement, token: string, ticket?: string): Promise<void> {
  const lifetime = new AbortController()
  window.addEventListener("pagehide", () => { lifetime.abort() }, { once: true })
  const admitted = host.dataset.lane ? await localAccount(window, host.dataset.lane, token, ticket, lifetime.signal) : undefined
  if (lifetime.signal.aborted) return
  let health: RuntimeHealth = { kind: "healthy" }
  let released: (() => void) | undefined
  let probing = false
  // The session owner resolves the opening address through detail. After that,
  // the address follows its selection, with one history entry per change.
  const target = admitted?.target
  const initialSessionId = target === undefined ? sessionFromPath(location.pathname)
    : target.kind === "session" && !target.action ? target.sessionId : undefined
  const address = createAddressFollower({ history, location })
  window.addEventListener("popstate", () => {
    const sessionId = address.popped()
    if (sessionId !== undefined) handle.command({ type: "selectSession", sessionId })
  }, { signal: lifetime.signal })
  // A connection that drops is usually a runtime restarting, and the same
  // token opens it again when it is back; the client reattaches on its own
  // and nothing here moves. Only a definite refusal means this page's token
  // is no longer the project's, and then the client has nothing to reattach
  // to: the gate takes its place. The runtime may be away when the fault is
  // first seen and back with another token later, so the page keeps asking,
  // slower each time, for as long as the runtime stays lost.
  const probe = async (delay: number): Promise<void> => {
    if (lifetime.signal.aborted || health.kind !== "faulted") {
      probing = false
      return
    }
    const admission = await tokenAdmitted(token, fetch, host.dataset.lane)
    if (lifetime.signal.aborted) return
    if (admission === "released") {
      probing = false
      if (health.kind === "faulted") released?.()
      return
    }
    if (admission === "refused") {
      handle.dispose()
      showGate(host, "refused")
      return
    }
    setTimeout(() => { void probe(Math.min(delay * 2, PROBE_MAX_MS)) }, delay)
  }
  const handle = mountClient(host, {
    onProjectRelease: (report) => { released = report },
    surface: "web",
    initialAccountTarget: target,
    onAccountTargetHandled: admitted?.handled,
    inputScope: location.origin,
    inputStorage: localInputStorage(location.origin),
    ...(initialSessionId === undefined ? {} : { initialSessionId }),
    // The runtime admits the upgrade only when the subprotocol is its token and
    // echoes it back, so an empty token fails the handshake at the runtime.
    socket: Socket.layerWebSocket(localSocketUrl(location.host, host.dataset.lane), { protocols: token }).pipe(
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    ),
    // The page states the identity of the bundle it loaded and the host
    // contract it was written for; the client offers the identity at every
    // attach and reloads the document when the runtime refuses it.
    ...(host.dataset.clientIdentity === undefined ? {} : { clientIdentity: host.dataset.clientIdentity }),
    ...(host.dataset.hostContract === undefined ? {} : { hostContract: Number(host.dataset.hostContract) }),
    capabilities: {
      account: admitted?.account,
      releaseOnPageHide: true,
      pageFrame: PAGE_FRAME_PATH,
      writeClipboardText: (text) => navigator.clipboard.writeText(text),
      openExternal: async (url) => {
        window.open(url, "_blank", "noopener")
      },
    },
    onSummary: (summary) => {
      applyTabIdentity(document, summary)
      if (summary.ready) address.follow(summary.sessionId)
      health = summary.health
      if (projectLeft(health)) admitted?.revoke()
      if (health.kind === "faulted" && health.refusal?.kind !== "project-released" && !probing) {
        probing = true
        void probe(PROBE_FIRST_MS)
      }
    },
    // oxlint-disable-next-line no-console -- boundary: the browser console is the only diagnostics sink this page has
    onDiagnostic: (message, detail) => console.warn(message, detail),
  })
}
