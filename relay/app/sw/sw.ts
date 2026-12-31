import { readNotificationAddress } from "../../../src/protocol/modules/remote/notification-address.js"
import { currentClient } from "../client/client-choice.js"
import { fetchAhead } from "../client/client-store.js"
import { createStoredPage } from "./stored-page.js"

/** The phone host's service worker. It receives Web Push while the app is
 *  closed: a push carries the message the runtime sealed to this device's
 *  keys, and the browser opened it before it got here. Tapping the
 *  notification opens the session it names, or focuses the app if it is
 *  already open.
 *
 *  It also shortens the next opening. After it shows a notification it fetches
 *  the client that the notification's machine serves now, from the relay the
 *  push names (`../client/client-store.ts`), and it opens the hosted page from a
 *  kept copy while the page's host is slow (`stored-page.ts`). It never opens
 *  the phone's database. Neither makes the app work offline, because the
 *  client is useless without its runtime. */

declare const self: ServiceWorkerGlobalScope

interface PushMessage {
  readonly title: string
  readonly body: string
  readonly url: string
  readonly tag?: string
  readonly relay?: string
}

/** The relay address a push names when it is a WebSocket URL, else nothing. */
const relayAddress = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  try {
    const url = new URL(value)
    return url.protocol === "ws:" || url.protocol === "wss:" ? value : undefined
  } catch {
    return undefined
  }
}

const readMessage = (event: PushEvent): PushMessage => {
  const fallback: PushMessage = { title: "Flywheel", body: "Something needs you.", url: "/" }
  try {
    const parsed: unknown = event.data?.json()
    if (typeof parsed !== "object" || parsed === null) return fallback
    const record: { title?: unknown; body?: unknown; url?: unknown; tag?: unknown; relay?: unknown } = parsed
    const relay = relayAddress(record.relay)
    return {
      title: typeof record.title === "string" ? record.title : fallback.title,
      body: typeof record.body === "string" ? record.body : fallback.body,
      url: typeof record.url === "string" ? record.url : fallback.url,
      ...(typeof record.tag === "string" ? { tag: record.tag } : {}),
      ...(relay === undefined ? {} : { relay }),
    }
  } catch {
    return fallback
  }
}

self.addEventListener("install", () => {
  void self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
  // Outside `waitUntil`: openings queue until the activation ends.
  void page.keepFirst().catch(() => {})
})

/** How long a tap waits for the window that iOS opens for it. A silent host
 *  holds that window back for the 1.5 s that the kept page waits. */
const REOPEN_MS = 10_000
const REOPEN_POLL_MS = 100

const page = createStoredPage()
/** Aborted when the app opens: the client it downloads then has the whole link. */
let preloading = new AbortController()

/** Fetches the client of the machine that a notification names, from the
 *  relay the push names. A push that names no relay preloads nothing. */
async function preload(url: string, relay: string | undefined, signal: AbortSignal): Promise<void> {
  if (relay === undefined) return
  const runtimeId = readNotificationAddress(new URL(url, self.location.origin).hash)?.selection.runtimeId
  if (runtimeId === undefined) return
  const identity = await currentClient(relay, runtimeId, (address) => fetch(address, { cache: "no-store", signal }))
  if (identity === undefined) return
  await fetchAhead({ runtimeId, relay, identity }, { fetch: (address) => fetch(address, { signal }), signal, progress: () => signal.throwIfAborted() })
}

self.addEventListener("fetch", (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== "GET" || url.origin !== self.location.origin) return
  if (url.pathname === "/" && request.mode === "navigate") {
    preloading.abort()
    preloading = new AbortController()
    return page.open(event)
  }
  const script = url.pathname === "/bootstrap.js" ? url.searchParams.get("v") : null
  if (script !== null) event.respondWith(page.script(script))
})

self.addEventListener("push", (event) => {
  const message = readMessage(event)
  const shown = self.registration.showNotification(message.title, {
    body: message.body,
    icon: "/icon-192.png",
    data: { url: message.url },
    ...(message.tag === undefined ? {} : { tag: message.tag }),
  })
  event.waitUntil(shown)
  // iOS can stop the worker at any moment after this, and any failure only
  // means that the next opening downloads.
  const { signal } = preloading
  event.waitUntil(shown.then(() => preload(message.url, message.relay, signal)).catch(() => {}))
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  const data: unknown = event.notification.data
  const url = typeof data === "object" && data !== null && "url" in data && typeof data.url === "string" ? data.url : "/"
  const destination = new URL(url, self.location.origin)
  // A fragment-only navigation keeps the old machine's document and client.
  destination.searchParams.set("notification", crypto.randomUUID())
  event.waitUntil((async () => {
    const open = await pageWindow()
    if (open) {
      try {
        await open.focus()
        // The bootstrap loads the addressed machine's matching client build.
        // Reusing this page's shell across machines can fail client admission.
        await open.navigate(destination.href)
        return
      } catch {
        // iOS can refuse focus for a suspended window. A new window still
        // delivers the tap to the exact address.
      }
    }
    if (await self.clients.openWindow(destination.href) === null) await addressReopened(destination.href)
  })())
})

async function pageWindow(): Promise<WindowClient | undefined> {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  return windows.find((client) => new URL(client.url).origin === self.location.origin)
}

/** iOS brings the app to the front for a tap, and opens it at its last or its
 *  start address when it had ended the page: `openWindow` then answers null and
 *  the tapped address is lost. The tap can also run before that window is
 *  listed. So this waits for the window and sends it to the address. */
async function addressReopened(address: string): Promise<void> {
  const deadline = Date.now() + REOPEN_MS
  while (Date.now() < deadline) {
    const open = await pageWindow().catch(() => undefined)
    if (open?.url === address) return
    try {
      if (open) {
        await open.navigate(address)
        return
      }
    } catch {
      // A window that is still loading can refuse.
    }
    await new Promise((resolve) => { setTimeout(resolve, REOPEN_POLL_MS) })
  }
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    // A browser may supply the renewed subscription, or only the old options.
    if (!event.newSubscription && event.oldSubscription) await self.registration.pushManager.subscribe(event.oldSubscription.options)
    for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) client.postMessage({ type: "flywheel.push.changed" }) // oxlint-disable-line unicorn/require-post-message-target-origin -- boundary: Service Worker Client.postMessage has no targetOrigin argument
  })())
})
