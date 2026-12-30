import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createComputed, createRoot } from "solid-js"

import * as relay from "../../src/protocol/modules/remote/relay-client.js"
import * as pairing from "../../src/protocol/modules/remote/relay-pairing.js"
import * as requests from "../../src/protocol/modules/remote/project-creation.js"
import { mountPerPlacement } from "./placement-client.js"
import { memoryNavigation } from "../src/test-support/browser-history-fixture.js"
import * as channel from "../../src/protocol/modules/remote/relay-channel.js"
import type { DeviceStore, RemoteSelection } from "../../src/protocol/modules/remote/relay-device.js"
import type { Placement } from "../../src/protocol/modules/remote/relay-protocol.js"
import type { AccountTarget, RemoteHostSnapshot } from "../src/host.js"
import { createRelayHost, type RelayHost } from "./relay-host.js"

/** The phone's own additions to the shared relay client: the install guide,
 *  with the browser's install prompt where it offers one. The shared picker's
 *  behavior is tested at its owner, `relay-client.test.ts`. */

const live: Placement = { id: "project", projectLabel: "Project", version: "0.0.8", protocolVersion: 2, state: "live" }
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
const watches: Parameters<typeof channel.watchPresence>[] = []
const windowListeners = new Map<string, (event: Event) => void>()
let host: RelayHost
let deviceStore: DeviceStore
let restoreWatch: () => void

beforeEach(async () => {
  windowListeners.clear()
  watches.length = 0
  Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => ({ matches: false }), addEventListener: (type: string, listener: (event: Event) => void) => windowListeners.set(type, listener) } })
  const watch = spyOn(channel, "watchPresence").mockImplementation((...args) => {
    watches.push(args)
    return { close() {} }
  })
  restoreWatch = () => watch.mockRestore()
  const keyPair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])
  deviceStore = {
    device: { keyPair, deviceId: "phone", publicKey: new Uint8Array(32) },
    label: () => "Phone",
    setLabel: async () => {},
    runtimes: async () => [{ runtimeId: "machine", publicKey: "", relay: "wss://relay.example", label: "Machine", pairedAt: 0 }],
    putRuntime: async () => {},
    removeRuntime: async () => {},
    selection: async () => ({ runtimeId: "machine", placementId: "project" }),
    setSelection: async () => {},
  }
  host = await createRelayHost(deviceStore)
})

afterEach(async () => {
  await host.capability.forget("machine")
  restoreWatch()
  if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
  else Reflect.deleteProperty(globalThis, "window")
})

describe("phone relay host", () => {
  test("first choice mounts the account, and a switch carries the target but not the old scope", async () => {
    const wakes: RemoteSelection[] = []
    const feeds: [string, AbortSignal][] = []
    const forgotten: RemoteSelection[] = []
    const colored: (RemoteSelection & { slot: number })[] = []
    const create = relay.createRelayClient
    using _client = spyOn(relay, "createRelayClient").mockImplementation(async (store, options) => ({
      ...await create(store, options),
      openProject: async selection => { wakes.push(selection) },
      connectAccountFeed: async (runtimeId, _receive, signal) => {
        feeds.push([runtimeId, signal])
        await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }) })
      },
      forgetProject: async (runtimeId, placementId) => { forgotten.push({ runtimeId, placementId }); return "in-use" as const },
      setProjectColor: async (runtimeId, placementId, slot) => { colored.push({ runtimeId, placementId, slot }) },
    }))
    const fresh = await createRelayHost({ ...deviceStore, selection: async () => undefined })
    try {
      const { navigation } = memoryNavigation()
      const mounts: ReturnType<RelayHost["placement"]>[] = []
      const targets: (AccountTarget | undefined)[] = []
      const opened: (string | undefined)[] = []
      const disposed: string[] = []
      const page = mountPerPlacement(fresh, (id, _notification, select, target) => {
        const mount = fresh.placement(select)
        mounts.push(mount)
        targets.push(target)
        opened.push(id)
        return { command() {}, dispose() { disposed.push(mount.inputScope()) } }
      }, { navigation, shownChat: () => "remembered" })
      const first = { runtimeId: "machine", placementId: "project" }
      const second = { runtimeId: "machine", placementId: "second" }
      watches.at(-1)![3]([live, { ...live, id: "second", state: "dormant" }])
      expect(mounts[0]?.account).toBeUndefined()
      fresh.capability.select(first)
      expect(mounts).toHaveLength(2)
      const account = mounts[1]!.account!
      expect([account.machineId, account.machineName, account.projectId]).toEqual(["machine", "Machine", "project"])
      expect(wakes).toEqual([])
      expect(feeds.map(([id]) => id)).toEqual(["machine"])
      expect(await account.forget("second")).toBe("in-use")
      await account.setProjectColor!("second", 4)
      expect(colored).toEqual([{ ...second, slot: 4 }])
      expect(wakes).toEqual([])
      expect(forgotten).toEqual([second])
      const form = new AbortController()
      const side = await account.attachDecision!("second", form.signal)
      expect(wakes).toEqual([second])
      expect(fresh.capability.snapshot().selected).toEqual(first)
      expect(mounts).toHaveLength(2)
      form.abort()
      expect(side.state).toBe("closed")
      const target = { kind: "session", sessionId: "shared" } as const
      const superseded = account.open("second", target)
      page.openAddress({ selection: first, sessionId: "other", attention: false })
      await superseded
      expect(mounts).toHaveLength(2)
      let handedOver = false
      await account.open("second", target, async commit => {
        expect(mounts).toHaveLength(2)
        handedOver = true
        // Opening withdraws the dormant placement before the live one appears.
        watches.at(-1)![3]([live])
        commit()
      })
      watches.at(-1)![3]([live, { ...live, id: "second" }])
      expect(handedOver).toBe(true)
      expect(wakes).toEqual([second, second, second])
      expect(disposed.at(-1)).toBe(JSON.stringify(first))
      expect(mounts.at(-1)?.account?.projectId).toBe("second")
      expect(mounts.at(-1)?.account?.reader).toBe(account.reader)
      expect(feeds).toHaveLength(1)
      expect(feeds[0]![1].aborted).toBe(false)
      expect(targets.at(-1)).toEqual(target)
      expect(opened.at(-1)).toBe("shared")
      await expect(account.open("second", target)).rejects.toThrow()
      for (const next of [{ ...target, action: "markUnread" }, { kind: "new" }, { kind: "search", query: "work" }] as const) {
        const current = mounts.at(-1)!.account!
        await current.open(current.projectId === "second" ? "project" : "second", next)
        expect(targets.at(-1)).toEqual(next)
        expect(opened.at(-1)).toBeUndefined()
      }
      let revoked = 0
      const last = mounts.at(-1)!.account!
      const untilRevoked = await last.attachDecision!("second", new AbortController().signal)
      const off = last.onRevoked!(() => { revoked++ })
      watches.at(-1)![4]("device_not_paired")
      expect(revoked).toBe(1)
      expect(untilRevoked.state).toBe("closed")
      expect(feeds[0]![1].aborted).toBe(true)
      await expect(last.forget("second")).rejects.toThrow()
      await expect(last.setProjectColor!("second", 7)).rejects.toThrow()
      expect(colored).toEqual([{ ...second, slot: 4 }])
      expect(forgotten).toEqual([second])
      off()
      using _pair = spyOn(pairing, "pairDevice").mockResolvedValue((await deviceStore.runtimes())[0]!)
      await fresh.capability.pair("code")
      expect(feeds).toHaveLength(2)
      expect(mounts.at(-1)?.account?.reader).not.toBe(last.reader)
      _pair.mockResolvedValue({ ...(await deviceStore.runtimes())[0]!, runtimeId: "other" })
      await fresh.capability.pair("other-code")
      expect(feeds).toHaveLength(2)
      fresh.capability.select({ ...first, runtimeId: "other" })
      expect(feeds[1]![1].aborted).toBe(true)
      expect(feeds[2]![0]).toBe("other")
      fresh.capability.select(first)
      expect(feeds[2]![1].aborted).toBe(true)
      expect(feeds[3]![0]).toBe("machine")
      const unpair = mounts.at(-1)!.account!.onRevoked!(() => { revoked++ })
      await fresh.capability.forget("machine")
      unpair()
      expect(revoked).toBe(2)
      expect(feeds[3]![1].aborted).toBe(true)
      expect(mounts.at(-1)?.account).toBeUndefined()
      page.handle.dispose()
    } finally {
      await fresh.capability.forget("other")
      await fresh.capability.forget("machine")
    }
  })

  test("Add project waits for live presence and carries a new session into the first mount", async () => {
    const fresh = await createRelayHost({ ...deviceStore, selection: async () => undefined })
    const targets: (AccountTarget | undefined)[] = []
    let mounted: ReturnType<RelayHost["placement"]>
    const page = mountPerPlacement(fresh, (_id, _notification, select, target) => {
      mounted = fresh.placement(select)
      targets.push(target)
      return { command() {}, dispose() {} }
    }, { navigation: memoryNavigation().navigation, shownChat: () => "remembered" })
    try {
      const publish = watches.at(-1)![3]
      const machine = { ...live, id: "machine", protocolVersion: 138 }
      publish([{ ...machine, protocolVersion: 137 }])
      expect(fresh.capability.offersOn?.("machine")).toBeUndefined()
      publish([machine])
      const offers = fresh.capability.offersOn?.("machine")
      expect(offers).toBeDefined()
      expect(offers!.folders).toBeUndefined()
      using _feed = spyOn(requests, "connectAccountFeed").mockResolvedValue(undefined)
      using _add = spyOn(requests, "addOfferedProject").mockResolvedValue({ kind: "added", project: live.id })
      let ready = false
      const adding = offers!.add({ kind: "offer", id: crypto.randomUUID() }).then(result => { ready = true; return result })
      publish([machine, { ...live, state: "dormant" }])
      await Promise.resolve()
      await Promise.resolve()
      expect(ready).toBe(false)
      publish([machine, live])
      expect(await adding).toEqual({ kind: "added", project: live.id })
      await fresh.capability.openAddedProject!("machine", live.id, AbortSignal.abort())
      expect(targets).toEqual([undefined])
      await fresh.capability.openAddedProject!("machine", live.id, new AbortController().signal)
      expect(targets).toEqual([undefined, { kind: "new" }])
      expect(fresh.capability.snapshot().selected?.placementId).toBe(live.id)
      const account = mounted!.account!
      const available: boolean[] = []
      const stop = createRoot(dispose => {
        createComputed(() => { available.push(account.projectOffers !== undefined) })
        return dispose
      })
      try {
        publish([machine, live])
        publish([{ ...machine, protocolVersion: 137 }, live])
        expect(available).toEqual([true, false])
      } finally { stop() }
      await expect(offers!.add({ kind: "offer", id: crypto.randomUUID() })).rejects.toThrow("updated")
      expect(_add).toHaveBeenCalledTimes(1)
    } finally {
      page.handle.dispose()
      await fresh.capability.forget("machine")
    }
  })

  test("a cold choice in the selected project waits for wake and draft handoff before delivering the target", async () => {
    using _feed = spyOn(requests, "connectAccountFeed").mockResolvedValue(undefined)
    const wake = Promise.withResolvers<requests.ProjectState>()
    using control = spyOn(requests, "controlProject").mockResolvedValueOnce("released").mockReturnValueOnce(wake.promise)
    const mounts: ReturnType<RelayHost["placement"]>[] = []
    const arrivals: [string | undefined, AccountTarget | undefined][] = []
    const page = mountPerPlacement(host, (id, _notification, select, target) => {
      mounts.push(host.placement(select))
      arrivals.push([id, target])
      return { command() {}, dispose() {} }
    }, { navigation: memoryNavigation().navigation, shownChat: () => "remembered" })
    try {
      const machine = { ...live, id: "machine", protocolVersion: 133 }
      watches[0]![3]([machine, live])
      await host.capability.projects!.releaseProject({ runtimeId: "machine", placementId: "project" }, "request")
      watches[0]![3]([machine, { ...live, state: "dormant" }])
      expect(control).toHaveBeenCalledTimes(1)
      const original = page.handle
      let saving = false
      const opening = mounts[0]!.account!.open("project", { kind: "new" }, async commit => {
        saving = true
        expect(page.handle).toBe(original)
        commit()
      })
      expect(saving).toBe(false)
      expect(page.handle).toBe(original)
      wake.resolve("open")
      await opening
      expect(control.mock.calls.map(([, id, action]) => [id, action])).toEqual([["project", "request"], ["project", "open"]])
      expect(saving).toBe(true)
      expect(arrivals.at(-1)).toEqual([undefined, { kind: "new" }])
      watches[0]![3]([machine, live])
      const target = { kind: "session", sessionId: "chosen" } as const
      await mounts.at(-1)!.account!.open("project", target)
      expect(arrivals.at(-1)).toEqual(["chosen", target])
      expect(control).toHaveBeenCalledTimes(2)
    } finally { page.handle.dispose() }
  })

  test("resolving the saved project id updates subscribers without replacing the placement", async () => {
    using _lookup = spyOn(requests, "resolveLegacyPlacement").mockResolvedValue("keyed")
    using _feed = spyOn(requests, "connectAccountFeed").mockResolvedValue(undefined)
    const mount = host.placement(() => {})
    const ids: string[] = []
    const dispose = createRoot(stop => {
      createComputed(() => { ids.push(mount.account!.projectId) })
      return stop
    })
    const changed = Promise.withResolvers<boolean>()
    const off = host.onSelectionChange(changed.resolve)
    try {
      watches[0]![3]([{ ...live, id: "machine" }, { ...live, id: "keyed" }])
      expect(await changed.promise).toBe(false)
      expect(ids).toEqual(["project", "keyed"])
    } finally { off(); dispose() }
  })

  test("a second tap during a shared draft save does not cancel both destinations", async () => {
    using _feed = spyOn(requests, "connectAccountFeed").mockResolvedValue(undefined)
    const targets: AccountTarget[] = []
    const account = host.placement((_selection, target) => targets.push(target)).account!
    watches[0]![3]([live, { ...live, id: "other" }])
    const saved = Promise.withResolvers<void>()
    let saving: Promise<void> | undefined
    const leave = (commit: () => void) => {
      saving ??= saved.promise.then(commit)
      return saving
    }
    const first = account.open("other", { kind: "new" }, leave)
    const second = account.open("other", { kind: "search", query: "new" }, leave)
    saved.resolve()
    await Promise.allSettled([first, second])
    expect(targets).toEqual([{ kind: "new" }])
    await expect(second).rejects.toThrow("already")
  })

  test("publishes the shared picker's changes with the install guide beside them", () => {
    const published: RemoteHostSnapshot[] = []
    const unsubscribe = host.capability.onChange((snapshot) => published.push(snapshot))
    try {
      watches[0]![3]([live])
      expect(published.at(-1)?.runtimes[0]?.placements).toEqual([live])
      expect(published.at(-1)?.install?.canPrompt).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  test("offers the browser's install prompt once, and the guide stops offering it after the answer", async () => {
    let prevented = false
    const prompt = { preventDefault: () => { prevented = true }, prompt: async () => {}, userChoice: Promise.resolve({ outcome: "accepted" as const }) }
    windowListeners.get("beforeinstallprompt")?.(Object.assign(new Event("beforeinstallprompt"), prompt))
    expect(prevented).toBe(true)
    expect(host.capability.snapshot().install?.canPrompt).toBe(true)
    expect(await host.capability.promptInstall?.()).toBe(true)
    expect(host.capability.snapshot().install?.canPrompt).toBe(false)
    expect(await host.capability.promptInstall?.()).toBe(false)
  })
})
