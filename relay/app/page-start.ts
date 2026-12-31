import type { DeviceRecord, PairedRuntime } from "../../src/protocol/modules/remote/relay-device.js"
import type { NotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"
import { parsePairingCodeUrl } from "../../src/protocol/modules/remote/relay-protocol.js"
import { chooseClient, readLastClient, writeLastClient, type ClientSource, type KnownRuntime } from "./client/client-choice.js"
import type { PageDeviceStore } from "./device/device-store.js"

/** What the hosted page does when it loads, also the load after it pairs: pair
 *  from a link when the URL carries one, otherwise load the client a paired
 *  machine serves, otherwise show the pairing screen. The page's DOM and
 *  network calls are effects passed in, so the order is testable without a
 *  browser. */

/** How long the page asks the relay which client the preferred machine
 *  serves before it chooses from what it already knows: short when this
 *  phone has loaded a client before and the browser likely holds it, long
 *  when there is nothing else to load or a machine was just paired, because
 *  a new machine attaches its projects to the relay in that time. */
const CURRENT_WAIT_MS = 3_000
const FIRST_CURRENT_WAIT_MS = 30_000
/** The machine a pairing just added, kept across the reload that follows it
 *  and until a load of the page draws something. */
const JUST_PAIRED_KEY = "flywheel-just-paired"

/** What the pairing screen shows and does. */
export interface PairingRequest {
  /** A code from the page's link, which the screen pairs from at once. */
  readonly code: string | undefined
  /** Set when this phone pairs with machines but none could load.
   *  `machine` names the one the page tried, when known. */
  readonly unreachable: { readonly machine: string | undefined } | undefined
  /** Pairs from a code, keeps the machine, and calls `paired` with its label;
   *  the page then loads again and opens that machine. Rejects with a message
   *  for the person when pairing fails. */
  pair(code: string, paired: (label: string) => void): Promise<void>
}

export interface PageStartEffects {
  readonly store: PageDeviceStore
  /** The app the person added to the Home Screen, not a browser tab. */
  readonly installed: boolean
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">
  /** Loads the page again from the start. */
  reload(): void
  /** The pairing code the page URL carries, removed from the URL so that a
   *  reload does not pair again. */
  takePairingCode(): string | undefined
  /** The address the notification link carries, when the page opened from one. */
  readonly notificationAddress?: () => NotificationAddress | undefined
  /** Which client each paired machine's relay names, waiting up to `waitMs`
   *  for the relay to name one for the preferred machine. */
  currentClients(paired: readonly PairedRuntime[], preferred: string | undefined, waitMs: number): Promise<KnownRuntime[]>
  /** Pairs `device` with the machine `code` names. */
  pairDevice(code: string, device: DeviceRecord): Promise<PairedRuntime>
  /** Resolves once the client has drawn, or when the relay answers that it
   *  cannot serve that client. Rejects when the download fails. */
  loadShell(source: ClientSource): Promise<"drawn" | "not-served">
  showPairing(request: PairingRequest): void
  /** Lets the person open the pairing screen from a start that is in trouble,
   *  because a relay that is gone for good fails every try. */
  offerPairing(request: PairingRequest): void
}

export function createPageStart(effects: PageStartEffects) {
  const { store, storage } = effects
  let shellLoaded = false

  // Every pairing reaches this one place, from the page's pairing screen or
  // from the shell it loaded. The page loads again, because Safari reads the
  // manifest link only once per load and the manifest must carry the new
  // machine into an app the person adds to the Home Screen next
  // (ARCH-PROTOCOL-070); the fresh load then opens that machine. A runtime
  // that keeps its pairing time is the same pairing under a new name. The
  // installed app has no manifest to rebuild, so its shell opens the machine
  // in place.
  store.onRuntimePut((runtime, previous) => {
    if (previous?.pairedAt === runtime.pairedAt) return
    if (effects.installed && shellLoaded) return
    void openPaired(runtime)
  })

  async function openPaired(runtime: PairedRuntime): Promise<void> {
    try {
      // The project the phone last opened is on another machine. The person
      // asked for this one, so the client opens on its machines list, where
      // this machine's projects are, and not on the other machine's project.
      const selection = await store.selection()
      if (selection !== undefined && selection.runtimeId !== runtime.runtimeId) await store.setSelection(undefined)
    } finally {
      storage.setItem(JUST_PAIRED_KEY, runtime.runtimeId)
      effects.reload()
    }
  }

  function showPairing(request: PairingRequest): void {
    storage.removeItem(JUST_PAIRED_KEY)
    effects.showPairing(request)
  }

  /** Resolves once something is drawn. Rejects when the page could not learn
   *  or fetch what to draw, which another load may repair. */
  async function start(): Promise<void> {
    const justPaired = storage.getItem(JUST_PAIRED_KEY) ?? undefined
    // A link is a request to pair, whatever this phone already pairs with
    // (PI-REMOTE-001), so it goes first and waits on no relay.
    const code = effects.takePairingCode()
    if (code !== undefined) return showPairing({ code, unreachable: undefined, pair })
    const paired = await store.runtimes()
    if (paired.length === 0) return showPairing({ code: undefined, unreachable: undefined, pair })
    const addressed = effects.notificationAddress?.()?.selection
    // The shell selects and saves the address itself. The page writes no
    // selection, because an IndexedDB write waits as long as another
    // process holds a transaction, which a suspended one can on iOS (WebKit bug
    // 315804). With a paired machine in the address it reads none
    // either (PI-REMOTE-028).
    const preferred = justPaired
      ?? (addressed !== undefined && paired.some((runtime) => runtime.runtimeId === addressed.runtimeId) ? addressed.runtimeId : undefined)
      ?? (await store.selection())?.runtimeId
    const lastLoaded = readLastClient(storage)
    const waitMs = justPaired !== undefined || lastLoaded === undefined ? FIRST_CURRENT_WAIT_MS : CURRENT_WAIT_MS
    // A phone with one saved machine and no selection still names that machine.
    const unreachable = (runtimeId: string | undefined): PairingRequest => ({
      code: undefined,
      unreachable: { machine: paired.find((runtime) => runtime.runtimeId === (runtimeId ?? (paired.length === 1 ? paired[0]?.runtimeId : undefined)))?.label },
      pair,
    })
    effects.offerPairing(unreachable(preferred))
    const runtimes = await effects.currentClients(paired, preferred, waitMs)
    const choice = chooseClient({ runtimes, preferred, lastLoaded })
    const wanted = runtimes.filter((runtime) => preferred === undefined || runtime.runtimeId === preferred)
    if (choice.kind === "pair" && wanted.length > 0 && wanted.every((runtime) => runtime.unreachable)) throw new Error("the relay gave no answer, and this phone has no client to load")
    let failure: unknown
    if (choice.kind === "load") {
      const chosen: ClientSource = { runtimeId: choice.runtimeId, relay: choice.relay, identity: choice.identity }
      const candidates = [chosen, ...(lastLoaded !== undefined && lastLoaded.identity !== chosen.identity && paired.some((runtime) => runtime.runtimeId === lastLoaded.runtimeId) ? [lastLoaded] : [])]
      for (const source of candidates) {
        // When the relay cannot serve this identity, or its download fails,
        // the next candidate may still be in this browser's cache.
        try {
          if (await effects.loadShell(source) === "not-served") continue
        } catch (cause) {
          failure ??= cause
          continue
        }
        shellLoaded = true
        storage.removeItem(JUST_PAIRED_KEY)
        writeLastClient(storage, source)
        return
      }
    }
    // Only the relay's own answer says that a machine is asleep or offline.
    if (failure !== undefined) throw failure
    // Every paired machine is asleep or offline, as far as the relay can
    // tell, so the person sees how to pair rather than a dead end
    // (PI-REMOTE-010).
    showPairing(unreachable(choice.kind === "load" ? choice.runtimeId : preferred))
  }

  async function pair(code: string, paired: (label: string) => void): Promise<void> {
    // The key is made here, at the first pairing, so that a phone that only
    // opens the page keeps nothing; text that is no pairing code makes none.
    parsePairingCodeUrl(code)
    const runtime = await effects.pairDevice(code, await store.ensureDevice())
    await store.putRuntime(runtime)
    paired(runtime.label)
  }

  return { start }
}
