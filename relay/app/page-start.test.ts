import { expect, test } from "bun:test"

import type { PairedRuntime, RemoteSelection } from "../../src/protocol/modules/remote/relay-device.js"
import { pairingCodeUrl } from "../../src/protocol/modules/remote/relay-protocol.js"
import type { ClientSource, KnownRuntime } from "./client/client-choice.js"
import type { PageDeviceStore } from "./device/device-store.js"
import { createPageStart, type PairingRequest } from "./page-start.js"

const A = "a".repeat(64)
const RELAY = "wss://relay.flywl.sh"
const CODE = pairingCodeUrl("https://remote.flywl.sh", { v: 1, relay: "wss://relay.flywl.sh", publicKey: "k".repeat(43), windowId: "window", secret: "secret", label: "Studio", expiresAt: 1 })

function machine(runtimeId: string, label: string): PairedRuntime {
  return { runtimeId, publicKey: `key-${runtimeId}`, relay: RELAY, label, pairedAt: 1 }
}

/** A phone as the page finds it at load: what its store holds, the code its
 *  URL carries, and which client each machine's relay names. Every effect
 *  the page has is recorded in the order it happened. */
async function phone(input: { readonly runtimes: readonly PairedRuntime[]; readonly selection: RemoteSelection | undefined; readonly code: string | undefined; readonly current: ReadonlyMap<string, string>; readonly served?: ReadonlySet<string>; readonly broken?: Set<string>; readonly unreachable?: ReadonlySet<string>; readonly address?: RemoteSelection; readonly installed?: boolean; readonly stuckSelectionWrite?: boolean; readonly justPaired?: string }) {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])
  if (!("privateKey" in generated)) throw new Error("expected an asymmetric key pair")
  let runtimes = [...input.runtimes]
  let selection = input.selection
  let code = input.code
  const events: unknown[] = []
  const screens: PairingRequest[] = []
  const offers: PairingRequest[] = []
  const listeners: Parameters<PageDeviceStore["onRuntimePut"]>[0][] = []
  // A phone that has paired has its key; one that has not makes it at pairing.
  const ownKey = { keyPair: generated, deviceId: "phone", publicKey: new Uint8Array(32) }
  let device = input.runtimes.length > 0 ? ownKey : undefined
  const store: PageDeviceStore = {
    get device() { return device },
    committedDevice: async () => device,
    ensureDevice: async () => {
      device ??= ownKey
      return device
    },
    label: () => "iPhone",
    setLabel: async () => {},
    runtimes: async () => runtimes,
    putRuntime: async (runtime) => {
      const previous = runtimes.find((existing) => existing.runtimeId === runtime.runtimeId)
      runtimes = [...runtimes.filter((existing) => existing.runtimeId !== runtime.runtimeId), runtime]
      for (const listener of listeners) listener(runtime, previous)
    },
    removeRuntime: async (runtimeId) => { runtimes = runtimes.filter((existing) => existing.runtimeId !== runtimeId) },
    selection: async () => { selectionReads += 1; return selection },
    setSelection: async (next) => {
      selectionWrites.push(next)
      if (input.stuckSelectionWrite) return new Promise<void>(() => {})
      selection = next
    },
    onRuntimePut: (listener) => { listeners.push(listener) },
  }
  let selectionReads = 0
  const selectionWrites: (RemoteSelection | undefined)[] = []
  const values = new Map<string, string>()
  if (input.justPaired !== undefined) values.set("flywheel-just-paired", input.justPaired)
  const page = createPageStart({
    store,
    installed: input.installed ?? false,
    notificationAddress: () => input.address ? { selection: input.address, sessionId: "chat", attention: true } : undefined,
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) }, removeItem: (key) => { values.delete(key) } },
    reload: () => { events.push("reload") },
    takePairingCode: () => {
      const taken = code
      code = undefined
      return taken
    },
    currentClients: async (paired, preferred, waitMs): Promise<KnownRuntime[]> => {
      events.push({ asked: paired.map((runtime) => runtime.runtimeId), preferred, waitMs })
      return paired.map((runtime) => ({ runtimeId: runtime.runtimeId, relay: runtime.relay, current: input.current.get(runtime.runtimeId), ...(input.unreachable?.has(runtime.runtimeId) ? { unreachable: true as const } : {}) }))
    },
    pairDevice: async (text, as) => {
      events.push({ paired: text, as: as.deviceId })
      return machine("studio", "Studio")
    },
    loadShell: async (source: ClientSource) => {
      if (input.broken?.has(source.identity)) {
        events.push({ broke: source.identity })
        throw new Error("the connection was lost")
      }
      if (input.served !== undefined && !input.served.has(source.identity)) {
        events.push({ failed: source })
        return "not-served"
      }
      events.push({ loaded: source })
      return "drawn"
    },
    offerPairing: (request) => { offers.push(request) },
    showPairing: (request) => {
      events.push({ pairing: request.code, unreachable: request.unreachable })
      screens.push(request)
    },
  })
  return { page, store, events, screens, offers, runtimes: () => runtimes, selection: () => selection, selectionReads: () => selectionReads, selectionWrites: () => selectionWrites }
}

/** Lets the page finish what a store write started. */
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0) })

test("a pairing link is used first, before the page asks about the machines it already pairs with", async () => {
  const subject = await phone({
    runtimes: [machine("desk", "Desk"), machine("laptop", "Laptop")],
    selection: { runtimeId: "desk", placementId: "p1" },
    code: CODE,
    current: new Map([["studio", A]]),
  })
  await subject.page.start()
  expect(subject.events).toEqual([{ pairing: CODE, unreachable: undefined }])

  const labels: string[] = []
  await subject.screens[0]!.pair(CODE, (label) => labels.push(label))
  await settle()
  expect(labels).toEqual(["Studio"])
  // The new machine joins the saved ones, and the page loads afresh, so that
  // the manifest it builds at load carries the new machine into an app the
  // person installs next (PI-REMOTE-032).
  expect(subject.runtimes().map((runtime) => runtime.runtimeId)).toEqual(["desk", "laptop", "studio"])
  expect(subject.selection()).toBeUndefined()
  expect(subject.events.slice(1)).toEqual([{ paired: CODE, as: "phone" }, "reload"])

  // The fresh page opens the new machine: the project selection on another
  // machine was cleared, and the page waits as long as a first pairing does
  // for the new machine to name its client. A later load is ordinary again.
  await subject.page.start()
  await subject.page.start()
  expect(subject.events.slice(3)).toEqual([
    { asked: ["desk", "laptop", "studio"], preferred: "studio", waitMs: 30_000 },
    { loaded: { runtimeId: "studio", relay: RELAY, identity: A } },
    { asked: ["desk", "laptop", "studio"], preferred: undefined, waitMs: 3_000 },
    { loaded: { runtimeId: "studio", relay: RELAY, identity: A } },
  ])
})

test("a pairing the loaded shell makes also loads the page again, and a new name for a machine does not", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: { runtimeId: "desk", placementId: "p1" }, code: undefined, current: new Map([["desk", A], ["studio", A]]) })
  await subject.page.start()
  expect(subject.events).toEqual([{ asked: ["desk"], preferred: "desk", waitMs: 30_000 }, { loaded: { runtimeId: "desk", relay: RELAY, identity: A } }])
  const loaded = subject.events.length

  // The shell keeps the name the machine now goes by: the same pairing.
  await subject.store.putRuntime({ ...machine("desk", "Desk"), label: "Studio desk" })
  await settle()
  expect(subject.events.length).toBe(loaded)
  expect(subject.selection()).toEqual({ runtimeId: "desk", placementId: "p1" })

  // The shell pairs a new machine, from Scan a code or a link tapped while it
  // is open. Safari built this load's manifest without it, so the page loads
  // again and opens the new machine, as a pairing on the page's own screen does.
  await subject.store.putRuntime(machine("studio", "Studio"))
  await settle()
  expect(subject.events.slice(loaded)).toEqual(["reload"])
  expect(subject.selection()).toBeUndefined()
  await subject.page.start()
  expect(subject.events.slice(loaded + 1)).toEqual([
    { asked: ["desk", "studio"], preferred: "studio", waitMs: 30_000 },
    { loaded: { runtimeId: "studio", relay: RELAY, identity: A } },
  ])

  // Pairing a machine again gives it a new pairing time, so it counts too.
  await subject.store.putRuntime({ ...machine("desk", "Studio desk"), pairedAt: 2 })
  await settle()
  expect(subject.events.at(-1)).toBe("reload")
})

test("the installed app loads again after a pairing on the page's screen, and its shell opens a machine it pairs in place", async () => {
  const subject = await phone({ installed: true, runtimes: [], selection: undefined, code: undefined, current: new Map([["studio", A]]) })
  await subject.page.start()
  // Showing the pairing screen makes no key, and neither does text that is
  // no pairing code; the pairing does.
  expect(subject.store.device).toBeUndefined()
  await expect(subject.screens[0]!.pair("https://remote.flywl.sh/#help=pairing", () => {})).rejects.toThrow("not a Flywheel pairing code")
  expect(subject.store.device).toBeUndefined()
  await subject.screens[0]!.pair(CODE, () => {})
  await settle()
  expect(subject.events).toEqual([{ pairing: undefined, unreachable: undefined }, { paired: CODE, as: "phone" }, "reload"])

  // The app has no manifest to rebuild, so the shell keeps the screen it shows.
  await subject.page.start()
  const loaded = subject.events.length
  await subject.store.putRuntime(machine("laptop", "Laptop"))
  await settle()
  expect(subject.events.slice(loaded - 1)).toEqual([{ loaded: { runtimeId: "studio", relay: RELAY, identity: A } }])
})

test("a notification opens its machine from the address without reading or writing the saved selection", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk"), machine("studio", "Studio")], selection: { runtimeId: "desk", placementId: "old" }, address: { runtimeId: "studio", placementId: "target" }, code: undefined, current: new Map([["desk", A], ["studio", "b".repeat(64)]]) })
  await subject.page.start()
  // The shell selects and saves the address itself; the page only prefers the machine.
  expect(subject.selection()).toEqual({ runtimeId: "desk", placementId: "old" })
  expect(subject.selectionWrites()).toEqual([])
  expect(subject.selectionReads()).toBe(0)
  expect(subject.events).toEqual([{ asked: ["desk", "studio"], preferred: "studio", waitMs: 30_000 }, { loaded: { runtimeId: "studio", relay: RELAY, identity: "b".repeat(64) } }])
})

test("a notification opening completes when a selection write never settles", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk"), machine("studio", "Studio")], selection: { runtimeId: "desk", placementId: "old" }, stuckSelectionWrite: true, address: { runtimeId: "studio", placementId: "target" }, code: undefined, current: new Map([["desk", A], ["studio", "b".repeat(64)]]) })
  const outcome = await Promise.race([
    subject.page.start().then(() => "opened", () => "failed"),
    new Promise<string>((resolve) => { setTimeout(() => resolve("stuck"), 30) }),
  ])
  expect(outcome).toBe("opened")
  expect(subject.selectionWrites()).toEqual([])
  expect(subject.events).toEqual([{ asked: ["desk", "studio"], preferred: "studio", waitMs: 30_000 }, { loaded: { runtimeId: "studio", relay: RELAY, identity: "b".repeat(64) } }])
})

test("the preferred machine is just-paired, then a paired notification's machine, then the saved selection", async () => {
  const justPaired = await phone({ runtimes: [machine("desk", "Desk"), machine("studio", "Studio")], selection: { runtimeId: "studio", placementId: "p" }, justPaired: "desk", address: { runtimeId: "studio", placementId: "target" }, code: undefined, current: new Map([["desk", A], ["studio", "b".repeat(64)]]) })
  await justPaired.page.start()
  expect(justPaired.selectionWrites()).toEqual([])
  expect(justPaired.selectionReads()).toBe(0)
  expect(justPaired.events[0]).toMatchObject({ preferred: "desk" })

  const unpairedAddress = await phone({ runtimes: [machine("desk", "Desk"), machine("studio", "Studio")], selection: { runtimeId: "desk", placementId: "saved" }, address: { runtimeId: "gone", placementId: "target" }, code: undefined, current: new Map([["desk", A]]) })
  await unpairedAddress.page.start()
  expect(unpairedAddress.selectionWrites()).toEqual([])
  expect(unpairedAddress.selectionReads()).toBe(1)
  expect(unpairedAddress.events[0]).toMatchObject({ preferred: "desk" })
})

test("saved machines that are all offline, with no link, show the pairing instructions rather than a load error", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: { runtimeId: "desk", placementId: "p1" }, code: undefined, current: new Map() })
  await subject.page.start()
  expect(subject.events).toEqual([
    { asked: ["desk"], preferred: "desk", waitMs: 30_000 },
    { pairing: undefined, unreachable: { machine: "Desk" } },
  ])
})

test("when the selected machine is offline, the page tries another machine and names it if its shell fails", async () => {
  const subject = await phone({
    runtimes: [machine("desk", "Desk"), machine("laptop", "Laptop")],
    selection: { runtimeId: "desk", placementId: "p1" },
    code: undefined,
    current: new Map([["laptop", A]]),
    served: new Set(),
  })
  await subject.page.start()
  expect(subject.events).toEqual([
    { asked: ["desk", "laptop"], preferred: "desk", waitMs: 30_000 },
    { failed: { runtimeId: "laptop", relay: RELAY, identity: A } },
    { pairing: undefined, unreachable: { machine: "Laptop" } },
  ])
})

test("the only saved machine is named in the note even when the phone has no project selection", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: undefined, code: undefined, current: new Map() })
  await subject.page.start()
  expect(subject.events).toEqual([
    { asked: ["desk"], preferred: undefined, waitMs: 30_000 },
    { pairing: undefined, unreachable: { machine: "Desk" } },
  ])
})

test("a client download that breaks off fails the start and shows no pairing steps, and the next try still opens the machine just paired", async () => {
  const broken = new Set<string>()
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: undefined, code: CODE, current: new Map([["desk", "b".repeat(64)], ["studio", A]]), broken })
  await subject.page.start()
  await subject.screens[0]!.pair(CODE, () => {})
  await settle()
  const paired = subject.events.length

  broken.add(A)
  await expect(subject.page.start()).rejects.toThrow("the connection was lost")
  expect(subject.events.slice(paired)).toEqual([{ asked: ["desk", "studio"], preferred: "studio", waitMs: 30_000 }, { broke: A }])
  // A machine or relay that is gone for good must not keep the person from
  // pairing with another one.
  expect(subject.offers.at(-1)).toMatchObject({ code: undefined, unreachable: { machine: "Studio" } })

  broken.clear()
  await subject.page.start()
  expect(subject.events.slice(paired + 2)).toEqual([
    { asked: ["desk", "studio"], preferred: "studio", waitMs: 30_000 },
    { loaded: { runtimeId: "studio", relay: RELAY, identity: A } },
  ])
})

test("when a newer client's download breaks off, the client this phone loaded last still opens", async () => {
  const current = new Map([["desk", A]])
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: undefined, code: undefined, current, broken: new Set(["b".repeat(64)]) })
  await subject.page.start()
  current.set("desk", "b".repeat(64))
  await subject.page.start()
  expect(subject.events.slice(-2)).toEqual([{ broke: "b".repeat(64) }, { loaded: { runtimeId: "desk", relay: RELAY, identity: A } }])
})

test("a phone that reaches no relay, with no client to fall back on, fails the start rather than saying its machine is asleep", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk")], selection: undefined, code: undefined, current: new Map(), unreachable: new Set(["desk"]) })
  await expect(subject.page.start()).rejects.toThrow("no answer")
  expect(subject.screens).toEqual([])
})

test("another machine's relay that answers does not say that the selected machine is asleep", async () => {
  const subject = await phone({ runtimes: [machine("desk", "Desk"), machine("laptop", "Laptop")], selection: { runtimeId: "desk", placementId: "p" }, code: undefined, current: new Map(), unreachable: new Set(["desk"]) })
  await expect(subject.page.start()).rejects.toThrow("no answer")
  expect(subject.screens).toEqual([])
})
