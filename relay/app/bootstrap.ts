import { HOST_CONTRACT_VERSION } from "../../src/protocol/client/host/host-contract.js"
import { readNotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"
import type { PhoneBootstrap } from "../../src/protocol/modules/remote/phone-bootstrap.js"
import { pairDevice } from "../../src/protocol/modules/remote/relay-pairing.js"
import { deviceIdentity, type PairedRuntime } from "../../src/protocol/modules/remote/relay-device.js"
import { scanPairingCode } from "../../webview/phone/qr-scan.js"
import { clientAddress, currentClient, type ClientSource, type KnownRuntime } from "./client/client-choice.js"
import type { ClientFiles } from "../../src/protocol/modules/remote/kept-client.js"
import { openClient, settleClients } from "./client/client-store.js"
import { openDeviceStore, type PageDeviceStore } from "./device/device-store.js"
import { installManifestHref, openCarriedStore } from "./device/install-carry.js"
import { createPageStart, type PairingRequest } from "./page-start.js"
import { CLIENT_FILE_SILENCE_MS, DRAW_SILENCE_MS, NETWORK_SILENCE_MS, STORAGE_SILENCE_MS, type StartWatch } from "./start-watch.js"

/** The hosted phone page. It owns what must outlive every client build (the
 *  device key and pairings, and the Web Push service worker beside it), picks
 *  the client build a paired machine serves, and loads that build's phone
 *  shell from the machine's relay. The shell and the client it mounts draw
 *  everything a person sees but two screens. The loading screen is in the
 *  document itself and stays until something else is drawn
 *  (`start-screen.ts`); `start-watch.ts` owns what happens when that takes
 *  too long. The pairing screen shows when no machine is paired, when the page
 *  opens with a pairing link, and when no paired machine could serve a client.
 *  The order of those decisions is `page-start.ts`.
 *
 *  It deploys almost never, so it holds no knowledge of the client beyond the
 *  host contract it states on `#root` and the device store it hands over. */

const CURRENT_POLL_MS = 1_000
/** How long after the first drawing the page does its upkeep. The client
 *  attaches to its machine in that time, which the person waits for. */
const UPKEEP_DELAY_MS = 3_000
const PRIVACY_URL = "https://github.com/wsauret/flywheel/blob/main/docs/privacy.md"

/** `localStorage`, or a store that keeps nothing where the browser refuses it. */
function localStore(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  try {
    return localStorage
  } catch {
    return { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  }
}

/** Asks the browser to keep this origin's storage, which holds the device key,
 *  through storage pressure and Safari's deletion of unvisited sites' data,
 *  so a bookmark of this page stays paired (PI-REMOTE-035). The browser
 *  decides: Chrome grants it to sites it trusts, such as installed ones, and
 *  Firefox asks the person once. A refusal or a browser without the API
 *  leaves the storage as it was. */
async function keepPairing(): Promise<void> {
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist()
  } catch {
    // No storage manager here: the storage stays best-effort.
  }
}

/** The app the person added to the Home Screen, as opposed to a browser tab. */
function installed(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || ("standalone" in navigator && navigator.standalone === true)
}

/** Safari uses the first manifest link the page inserts in a load, also one
 *  inserted after the store's first read, and ignores a later change to it. */
async function insertManifest(store: PageDeviceStore): Promise<void> {
  const link = document.createElement("link")
  link.rel = "manifest"
  link.href = await installManifestHref(location.origin, store)
  document.head.append(link)
}

function pageRoot(): HTMLElement {
  const root = document.querySelector<HTMLElement>("#root")
  if (!root) throw new Error("the hosted page has no #root")
  return root
}

/** Asks every paired machine's relay which client it serves, again each
 *  second until the relay names one for the preferred machine (or for any
 *  machine, with none preferred) or `waitMs` runs out, and answers the last
 *  word for each. Each round is progress, and ends by itself. */
async function currentClients(watch: StartWatch, paired: readonly PairedRuntime[], preferred: string | undefined, waitMs: number): Promise<KnownRuntime[]> {
  const deadline = Date.now() + waitMs
  for (;;) {
    watch.expect(NETWORK_SILENCE_MS, "network")
    const known = await Promise.all(paired.map(async (runtime): Promise<KnownRuntime> => {
      let answered = false
      const current = await currentClient(runtime.relay, runtime.runtimeId, async (url) => {
        const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(CURRENT_POLL_MS * 5) })
        // Any other status is a relay in trouble, not its word on the machine.
        answered = response.ok || response.status === 404 || response.status === 503
        return response
      })
      return { runtimeId: runtime.runtimeId, relay: runtime.relay, current, ...(answered ? {} : { unreachable: true }) }
    }))
    // The person may have opened the pairing screen meanwhile, which a late
    // answer must not draw again.
    watch.signal.throwIfAborted()
    const answered = known.some((runtime) => runtime.current !== undefined && (preferred === undefined || runtime.runtimeId === preferred))
    if (answered || Date.now() + CURRENT_POLL_MS > deadline) return known
    await new Promise((resolve) => { setTimeout(resolve, CURRENT_POLL_MS) })
  }
}

/** Loads one client build's phone shell, both files whole before either
 *  applies, so the client never draws unstyled. Resolves with the files once
 *  the client has drawn, or with nothing when the relay cannot serve it. */
async function loadShell(watch: StartWatch, root: HTMLElement, source: ClientSource, bootstrap: PhoneBootstrap): Promise<ClientFiles | undefined> {
  const files = await openClient(source, {
    fetch: (url, signal) => fetch(url, { signal }),
    signal: watch.signal,
    progress: () => watch.expect(CLIENT_FILE_SILENCE_MS, "network"),
  })
  if (files === undefined) return undefined
  watch.expect(DRAW_SILENCE_MS, "draw")
  // From here the client owns `#root`, where a pairing screen would join it.
  document.querySelector("#start .pair-instead")?.remove()
  root.dataset.clientIdentity = source.identity
  root.dataset.hostContract = String(HOST_CONTRACT_VERSION)
  const style = document.createElement("style")
  style.textContent = files.style
  // A shell bundle is a classic script that never reads its own address
  // (`webview/build.ts`). As text it runs on insertion. The comment gives its
  // errors and stack traces the address it came from.
  const script = document.createElement("script")
  script.textContent = `${files.script}\n//# sourceURL=${clientAddress(source)}/webview.js`
  window.flywheelPhoneBootstrap = bootstrap
  document.head.append(style, script)
  await watch.drawn
  return files
}

/** Registers the service worker, which also opens this page while its host is
 *  slow and which the client registers only for notifications. A page that asks
 *  again finds the same registration. */
async function installWorker(): Promise<void> {
  await navigator.serviceWorker.register("/sw.js")
}

/** Adds the way to the pairing screen to the loading screen, whose styles show
 *  it only while the start is in trouble. */
function offerPairing(show: () => void): void {
  document.querySelector("#start")?.append(element("button", { type: "button", className: "pair-instead", onclick: show }, "Pair with another machine"))
}

function screen(root: HTMLElement, build: (main: HTMLElement) => void): void {
  const main = document.createElement("main")
  main.className = "boot"
  build(main)
  root.replaceChildren(main)
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, properties: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag)
  Object.assign(created, properties)
  created.append(...children)
  return created
}

/** The pairing screen. It shows when no machine is paired, when the page
 *  opens with a pairing link, and when every paired machine is asleep or
 *  offline, which it then says above the steps, with a way to try again. */
function showPairing(root: HTMLElement, store: PageDeviceStore, request: PairingRequest): void {
  const status = element("p", { className: "status" })
  status.setAttribute("role", "status")
  const controls: (HTMLButtonElement | HTMLInputElement)[] = []
  const pair = async (text: string) => {
    if (text.trim().length === 0) return
    for (const control of controls) control.disabled = true
    status.className = "status"
    status.textContent = "Pairing with the machine..."
    try {
      await request.pair(text.trim(), (label) => { status.textContent = `Paired with ${label}. Opening Flywheel...` })
    } catch (cause) {
      status.className = "status warn"
      status.textContent = cause instanceof Error ? cause.message : String(cause)
      for (const control of controls) control.disabled = false
    }
  }
  const name = element("input", { type: "text", autocomplete: "off", value: store.label() })
  name.setAttribute("enterkeyhint", "done")
  name.addEventListener("change", () => { void store.setLabel(name.value) })
  const link = element("input", { type: "text", autocomplete: "off", placeholder: "or paste the link from the code" })
  link.setAttribute("inputmode", "url")
  link.setAttribute("aria-label", "Pairing link")
  const submit = element("button", { type: "submit" }, "Pair")
  const form = element("form", {}, link, submit)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    void pair(link.value)
  })
  controls.push(name, link, submit)
  screen(root, (main) => {
    main.append(element("h1", {}, "Pair this device with a machine"))
    if (request.unreachable !== undefined) {
      const machine = request.unreachable.machine
      main.append(
        element("p", { className: "status warn" }, `${machine === undefined ? "Flywheel could not load from the paired machine" : `Flywheel could not load from ${machine}`}. It is asleep or offline. Wake it and try again, or pair this device with another machine.`),
        element("button", { type: "button", onclick: () => location.reload() }, "Try again"),
      )
    }
    const lead = element("p", {}, "On the machine, run ", element("code", {}, "flywheel remote pair"), " or type ", element("code", {}, "/remote"), " in Flywheel, then scan the code it shows or paste its link below.")
    main.append(lead, element("label", {}, "This device's name, as the machine will list it", name))
    if (navigator.mediaDevices) {
      const scan = element("button", { className: "primary", type: "button", onclick: async () => {
        const read = await scanPairingCode()
        if (read !== undefined) await pair(read)
      } }, "Scan a code")
      controls.push(scan)
      main.append(scan)
    }
    main.append(form, status, element("p", { className: "fine" }, element("a", { href: PRIVACY_URL, target: "_blank", rel: "noopener" }, "Privacy")))
  })
  if (request.code !== undefined) void pair(request.code)
}

/** A pairing link opened from the camera app lands here with the code in the
 *  fragment. The page consumes it before anything else, whatever machines
 *  this phone already pairs with. A link tapped while the shell is open
 *  arrives as a hash change, which the shell pairs from itself; the page
 *  learns of that pairing from the store (`page-start.ts`). */
function takePairingCode(): string | undefined {
  if (!new URLSearchParams(location.hash.slice(1)).has("p")) return undefined
  const code = location.hash
  history.replaceState(history.state, "", location.pathname)
  return code
}

async function boot(watch: StartWatch): Promise<void> {
  const root = pageRoot()
  watch.expect(STORAGE_SILENCE_MS, "storage")
  const store = await openCarriedStore(window, installed(), openDeviceStore)
  if (store.device !== undefined) void keepPairing()
  store.onRuntimePut(() => { void keepPairing() })
  if (!installed()) await insertManifest(store)
  let known: readonly KnownRuntime[] = []
  let opened: { readonly source: ClientSource; readonly files: ClientFiles } | undefined
  const page = createPageStart({
    store,
    installed: installed(),
    storage: localStore(),
    reload: () => location.reload(),
    takePairingCode,
    notificationAddress: () => readNotificationAddress(location.hash),
    currentClients: async (paired, preferred, waitMs) => {
      const answers = await currentClients(watch, paired, preferred, waitMs)
      known = answers
      return answers
    },
    pairDevice: (code, device) => pairDevice(code, { publicKey: device.publicKey, sign: deviceIdentity(device).sign, label: store.label() }),
    // A shell loads only for a phone that has paired, so its key exists. The
    // shell's store is the page's, with the key it reads as a plain field.
    loadShell: async (source) => {
      watch.expect(STORAGE_SILENCE_MS, "storage")
      const device = await store.committedDevice()
      if (device === undefined) throw new Error("this phone has machines but no key")
      const files = await loadShell(watch, root, source, { store: { ...store, device } })
      if (files === undefined) return "not-served"
      opened = { source, files }
      return "drawn"
    },
    showPairing: (request) => showPairing(root, store, request),
    offerPairing: (request) => offerPairing(() => showPairing(root, store, request)),
  })
  // A try that was given up must not take the pairing code from the URL.
  watch.expect(STORAGE_SILENCE_MS, "storage")
  await page.start()
  setTimeout(() => {
    void store.runtimes().then(async (paired) => {
      // A phone that never pairs keeps nothing, so it gets no worker either.
      await Promise.all([settleClients({ opened, known, paired }), paired.length > 0 ? installWorker() : undefined])
    }).catch((cause: unknown) => {
      // oxlint-disable-next-line no-console -- boundary: the browser console is the only diagnostics sink this page has
      console.warn("Flywheel could not prepare its next opening", cause)
    })
  }, UPKEEP_DELAY_MS)
}

const watch = window.flywheelStart
if (!watch) throw new Error("the hosted page did not start its watch")
boot(watch).catch((cause: unknown) => {
  if (watch.signal.aborted) return
  // oxlint-disable-next-line no-console -- boundary: the browser console is the only diagnostics sink this page has
  console.warn("Flywheel could not start", cause)
  watch.fail()
})
