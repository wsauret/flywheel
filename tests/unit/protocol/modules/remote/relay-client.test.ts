import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { Exit } from "effect"

import { createRuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import * as channel from "../../../../../src/protocol/modules/remote/relay-channel.js"
import { canCreateProject, machineStatus, needsRuntime, projectPlacements, projectStatus, selectedMachine, type MachinePickerSnapshot, type RemoteRuntimeSummary } from "../../../../../src/protocol/modules/remote/machine-picker.js"
import type { PairedRuntime } from "../../../../../src/protocol/modules/remote/relay-device.js"
import * as creating from "../../../../../src/protocol/modules/remote/project-creation.js"
import * as pairing from "../../../../../src/protocol/modules/remote/relay-pairing.js"
import type { Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { closeClients, endedChannel, live, nextChange, openClient, paired, restores, runSocket, selected, watches } from "./relay-client-fixture.js"

afterEach(closeClients)

describe("relay client selection", () => {
  test("forgetting the selected machine stops its watch and parked wake, clears selection and makes the next choice a first one", async () => {
    const { client, stored } = await openClient(selected)
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([dormant])
    const attach = spyOn(channel, "attachDeviceChannel").mockRejectedValueOnce(new channel.RelayRefusal("runtime_starting"))
    restores.push(() => attach.mockRestore())
    const starting = nextChange(client, (snapshot) => snapshot.start?.status === "starting")
    const run = runSocket(client)
    await starting
    const selectionChanges = mock((_placementChanged: boolean) => {})
    const unsubscribe = client.onSelectionChange(selectionChanges)
    try {
      await client.forget("machine")
      expect(selectionChanges.mock.calls).toEqual([[true]])
      expect(client.snapshot().start).toBeUndefined()
      expect(client.snapshot().runtimes).toEqual([])
      expect(client.snapshot().selected).toBeUndefined()
      expect(stored).toEqual({ runtimes: [], selection: undefined })
      // The watch the forget closed reports its end; a forgotten machine is not watched again.
      watches[0]![4]("closed")
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(watches).toHaveLength(1)
      // The parked attach fails now rather than at the end of the start window.
      expect(Exit.isFailure(await run)).toBe(true)
      client.select({ runtimeId: "other", placementId: "project" })
      expect(selectionChanges.mock.calls).toEqual([[true]])
    } finally {
      unsubscribe()
    }
  })
})

describe("relay client preview", () => {
  test("a preview opens another project once and attaches beside the selected one, which stays as it is", async () => {
    const { client, stored } = await openClient(selected)
    const open = spyOn(creating, "controlProject").mockResolvedValue("open")
    const attach = spyOn(channel, "attachDeviceChannel").mockImplementation(async () => endedChannel())
    restores.push(() => open.mockRestore(), () => attach.mockRestore())
    // The first protocol whose machine opens a project on request.
    const report = (state: Placement["state"]) => ["machine", "project", "other"].map((id): Placement => ({ ...live, id, protocolVersion: 133, state: id === "other" ? state : "live" }))
    watches[0]![3](report("dormant"))
    const changes = mock((_placementChanged: boolean) => {})
    restores.push(client.onSelectionChange(changes))
    const socket = await client.previewSocket({ runtimeId: "machine", placementId: "other" })
    watches[0]![3](report("live"))
    await runSocket({ socket })
    await runSocket({ socket })
    await runSocket(client)
    expect(open).toHaveBeenCalledTimes(1)
    expect(attach.mock.calls.map((call) => call[2])).toEqual(["other", "other", "project"])
    expect(client.snapshot().selected).toEqual(selected)
    expect(stored.selection).toEqual(selected)
    expect(changes).not.toHaveBeenCalled()
    watches[0]![3](report("dormant"))
    open.mockRejectedValueOnce(new Error("The folder is gone."))
    await expect(client.previewSocket({ runtimeId: "machine", placementId: "other" })).rejects.toThrow("The folder is gone.")
  })
})

describe("relay client earlier placement ids", () => {
  test("a selection saved under an earlier release's id asks the machine once and selects the same project's current id without leaving it", async () => {
    const { client, stored, resolveLegacy } = await openClient(selected)
    // `selected` is the stored selection: an id the machine no longer announces.
    resolveLegacy.mockResolvedValue("keyed")
    const selectionChanges = mock((_placementChanged: boolean) => {})
    const unsubscribe = client.onSelectionChange(selectionChanges)
    try {
      const report = [{ ...live, id: "machine", projectLabel: "desk" }, { ...live, id: "keyed" }]
      const resolved = nextChange(client, (snapshot) => snapshot.selected?.placementId === "keyed")
      watches[0]![3](report)
      await resolved
      expect(resolveLegacy.mock.calls.map(([address, placementId]) => [address.runtimeId, placementId])).toEqual([["machine", "project"]])
      expect(stored.selection).toEqual({ runtimeId: "machine", placementId: "keyed" })
      expect(selectionChanges.mock.calls).toEqual([[false]])
      watches[0]![3](report)
      // A notification can still name the earlier id after conversion.
      const again = nextChange(client, (snapshot) => snapshot.selected?.placementId === "keyed")
      client.select(selected)
      await again
      expect(resolveLegacy).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  test("attaches only once presence lists the selection, so no attach names an earlier id, also while the machine is offline", async () => {
    const { client, resolveLegacy } = await openClient(selected)
    resolveLegacy.mockResolvedValue("keyed")
    const attach = spyOn(channel, "attachDeviceChannel").mockResolvedValue(endedChannel())
    restores.push(() => attach.mockRestore())
    const parked = runSocket(client)
    watches[0]![3]([])
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(attach).not.toHaveBeenCalled()
    const resolved = nextChange(client, (snapshot) => snapshot.selected?.placementId === "keyed")
    watches[0]![3]([{ ...live, id: "machine" }, { ...live, id: "keyed" }])
    await resolved
    // The parked attach ends with the earlier selection, and the client's next one attaches to the current id.
    expect(Exit.isFailure(await parked)).toBe(true)
    await runSocket(client)
    expect(attach.mock.calls.map((call) => call[2])).toEqual(["keyed"])
  })

  test("asks again on the client's backoff after a machine could not answer, and moves the host's state before it stores the new selection", async () => {
    const moved: unknown[] = []
    const { client, stored, resolveLegacy } = await openClient(selected, { moveSelectionState: async (from, to) => { moved.push([from, to, stored.selection]) } })
    resolveLegacy.mockRejectedValueOnce(new Error("channel_limit")).mockResolvedValue("keyed")
    const resolved = nextChange(client, (snapshot) => snapshot.selected?.placementId === "keyed")
    watches.at(-1)![3]([{ ...live, id: "machine" }, { ...live, id: "keyed" }])
    await resolved
    expect(resolveLegacy).toHaveBeenCalledTimes(2)
    expect(moved).toEqual([[selected, { runtimeId: "machine", placementId: "keyed" }, selected]])
    expect(stored.selection).toEqual({ runtimeId: "machine", placementId: "keyed" })
  })

  test("asks nothing while the machine still announces the selected id or offers no machine placement, and keeps an id the machine does not know", async () => {
    const { client, stored, resolveLegacy } = await openClient(selected)
    watches[0]![3]([live, { ...live, id: "machine" }])
    watches[0]![3]([{ ...live, id: "other" }])
    expect(resolveLegacy).not.toHaveBeenCalled()
    watches[0]![3]([{ ...live, id: "machine" }])
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(resolveLegacy).toHaveBeenCalledTimes(1)
    expect(client.snapshot().selected).toEqual(selected)
    expect(stored.selection).toEqual(selected)
  })
})

describe("relay client presence recovery", () => {
  test.each(["closed", "error"] as const)("keeps the selected screen through %s and presence recovery", async (reason) => {
    const { client } = await openClient(selected)
    watches[0]![3]([live])
    const pickerStates: boolean[] = []
    const unsubscribe = client.onChange((snapshot) => pickerStates.push(needsRuntime(snapshot)))
    try {
      watches[0]![4](reason)
      expect(client.snapshot().runtimes[0]?.placements).toEqual([live])
      expect(needsRuntime(client.snapshot())).toBe(false)
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(watches).toHaveLength(2)
      watches[1]![3]([live])
      expect(pickerStates).not.toContain(true)
      expect(client.snapshot().selected).toEqual(selected)
    } finally {
      unsubscribe()
    }
  })

  test("keeps waiting when the first presence connection fails before answering", async () => {
    const { client } = await openClient(selected)
    expect(needsRuntime(client.snapshot())).toBe(false)
    watches[0]![4]("error")
    expect(needsRuntime(client.snapshot())).toBe(false)
  })

  test("requests a runtime stage through a warm offline and dormant transition without changing the selected project", async () => {
    const { client } = await openClient(selected)
    watches[0]![3]([live])
    expect(needsRuntime(client.snapshot())).toBe(false)
    watches[0]![3]([])
    expect(needsRuntime(client.snapshot())).toBe(true)
    expect(client.snapshot().runtimes[0]?.presence).toBe("offline")
    expect(client.snapshot().selected).toEqual(selected)
    watches[0]![3]([{ ...live, state: "dormant" }])
    expect(needsRuntime(client.snapshot())).toBe(true)
    expect(client.snapshot().selected).toEqual(selected)
    watches[0]![3]([live])
    expect(needsRuntime(client.snapshot())).toBe(false)
    expect(client.snapshot().selected).toEqual(selected)
  })

  test("feed and removal need protocol 134, but project colors need 136", async () => {
    const { client } = await openClient(selected)
    using attach = spyOn(channel, "attachDeviceChannel").mockRejectedValue(new Error("offline"))
    const feed = () => client.connectAccountFeed("machine", () => {}, new AbortController().signal)
    const forget = () => client.forgetProject("machine", selected.placementId)
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 133 }, live])
    await expect(feed()).rejects.toThrow("updated Flywheel")
    await expect(forget()).rejects.toThrow("updated Flywheel")
    expect(attach).not.toHaveBeenCalled()
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 134 }, live])
    await expect(feed()).rejects.toThrow("offline")
    await expect(forget()).rejects.toThrow("offline")
    const color = () => client.setProjectColor("machine", selected.placementId, 1)
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 135 }, live])
    await expect(color()).rejects.toThrow("updated Flywheel")
    expect(attach).toHaveBeenCalledTimes(2)
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 136 }, live])
    await expect(color()).rejects.toThrow("offline")
    expect(attach).toHaveBeenCalledTimes(3)
  })

  test("shows the picker when pairing is revoked and does not retry", async () => {
    const { client } = await openClient(selected)
    watches[0]![3]([live])
    const revoked = mock(() => {})
    using attach = spyOn(channel, "attachDeviceChannel").mockRejectedValueOnce(new channel.RelayRefusal("closed"))
    await expect(client.connectAccountFeed("machine", () => {}, new AbortController().signal, revoked)).rejects.toThrow()
    expect(revoked).not.toHaveBeenCalled()
    watches[0]![4]("device_not_paired")
    await expect(client.connectAccountFeed("machine", () => {}, new AbortController().signal, revoked)).rejects.toThrow()
    expect(revoked).toHaveBeenCalledTimes(1)
    expect(attach).toHaveBeenCalledTimes(1)
    expect(needsRuntime(client.snapshot())).toBe(true)
    expect(client.snapshot().runtimes[0]).toMatchObject({ presence: "unpaired", placements: [] })
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(watches).toHaveLength(1)
  })

  test.each(["attach", "account feed"] as const)("a refused %s says that the machine unpaired this device while presence still lists it, until the device pairs again", async (refused) => {
    const closed = mock(() => {})
    const { client } = await openClient(selected, {}, closed)
    watches[0]![3]([live])
    using attach = spyOn(channel, "attachDeviceChannel").mockRejectedValue(new channel.RelayRefusal("device_not_paired"))
    if (refused === "attach") expect(Exit.isFailure(await runSocket(client))).toBe(true)
    else await expect(client.connectAccountFeed("machine", () => {}, new AbortController().signal)).rejects.toThrow()
    expect(client.snapshot().runtimes[0]).toMatchObject({ presence: "unpaired", placements: [] })
    expect(client.pairingLifetime("machine")?.aborted).toBe(true)
    expect(closed).toHaveBeenCalledTimes(1)
    // The client's next attempt ends at once and asks the machine nothing.
    expect(Exit.isFailure(await runSocket(client))).toBe(true)
    expect(attach).toHaveBeenCalledTimes(1)
    attach.mockResolvedValue(endedChannel())
    using _pair = spyOn(pairing, "pairDevice").mockResolvedValue(paired)
    await client.pair("https://remote.example/#p=code")
    watches.at(-1)![3]([live])
    expect(client.snapshot().runtimes[0]?.presence).toBe("online")
    expect(client.pairingLifetime("machine")?.aborted).toBe(false)
    await runSocket(client)
    expect(attach).toHaveBeenCalledTimes(2)
  })

  test.each(["before", "after"] as const)("an open chat states at once that the machine unpaired this device when presence says so %s its channel closes", async (order) => {
    const { client } = await openClient(selected)
    watches[0]![3]([live])
    const channelClosed = Promise.withResolvers<void>()
    const { ws, streams } = endedChannel()
    using attach = spyOn(channel, "attachDeviceChannel").mockResolvedValue({
      ws,
      streams: { ...streams, readable: new ReadableStream({ start: (controller) => { void channelClosed.promise.then(() => { controller.close() }) } }) },
    })
    const connection = createRuntimeConnection({ socket: client.socket, waitForBackoff: async () => {} })
    const stated = new Promise((resolve) => { connection.onHealthChange(resolve) })
    connection.subscribe(() => {})
    try {
      while (attach.mock.calls.length === 0) await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      if (order === "before") watches[0]![4]("device_not_paired")
      channelClosed.resolve()
      if (order === "after") {
        // The next attach already waits for the machine to list the project.
        watches[0]![3]([])
        await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
        watches[0]![4]("device_not_paired")
      }
      expect(await stated).toMatchObject({ kind: "faulted", cause: "This device is not paired with the machine. Pair it again." })
    } finally {
      await connection.close()
    }
  })
})

describe("relay client pairing", () => {
  test("a request to a machine that is not selected ends only that machine's pairing when it is refused, in words, and dials it no more", async () => {
    const { client } = await openClient(selected)
    using _pair = spyOn(pairing, "pairDevice").mockResolvedValue({ ...paired, runtimeId: "other", label: "Other" })
    using attach = spyOn(channel, "attachDeviceChannel").mockImplementation(async () => { throw new channel.RelayRefusal("device_not_paired") })
    const dormant = { runtimeId: "other", placementId: "asleep" }
    const words = "This device is not paired with the machine. Pair it again."
    try {
      for (const act of [() => client.openProject(dormant), () => client.createProject("other", "owner/tool")]) {
        attach.mockClear()
        await client.pair("https://remote.example/#p=code")
        watches[0]![3]([live])
        watches.at(-1)![3]([{ ...live, id: "other", protocolVersion: 138 }, { ...live, id: "asleep", state: "dormant" }])
        await expect(act()).rejects.toThrow(words)
        expect(attach.mock.calls.map((call) => call[1])).toEqual(["other"])
        expect(client.snapshot().runtimes.map(({ runtimeId, presence }) => [runtimeId, presence])).toEqual([["machine", "online"], ["other", "unpaired"]])
        await expect(client.openProject(dormant)).rejects.toThrow()
        expect(attach).toHaveBeenCalledTimes(1)
        expect(client.snapshot().controls).toBeUndefined()
      }
      expect(client.snapshot().creation).toMatchObject({ status: "failed", message: words })
    } finally { await client.forget("other") }
  })

  test("pairs a second machine, watches both and persists their simultaneous name changes", async () => {
    const { client, stored } = await openClient(selected)
    const other: PairedRuntime = { ...paired, runtimeId: "other", label: "Other" }
    const pair = spyOn(pairing, "pairDevice").mockResolvedValue(other)
    restores.push(() => pair.mockRestore())
    const states: string[] = []
    const unsubscribe = client.onChange((snapshot) => states.push(snapshot.pairing.status))
    try {
      await client.pair("https://remote.example/#p=code")
      expect(pair.mock.calls[0]?.[0]).toBe("https://remote.example/#p=code")
      expect(pair.mock.calls[0]?.[1].label).toBe("Laptop")
      expect(stored.runtimes.map((runtime) => runtime.runtimeId)).toEqual(["machine", "other"])
      expect(watches.map((watch) => watch[1])).toEqual(["machine", "other"])
      expect(client.snapshot().runtimes.map((runtime) => [runtime.runtimeId, runtime.presence])).toEqual([["machine", "watching"], ["other", "watching"]])
      expect(states[0]).toBe("pairing")

      watches[0]![3]([{ ...live, id: "machine", projectLabel: "desk" }, live])
      expect(client.snapshot().runtimes[0]?.label).toBe("desk")
      watches[1]![3]([{ ...live, id: "other", projectLabel: "dev (desk)" }])
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(Object.fromEntries(stored.runtimes.map((runtime) => [runtime.runtimeId, runtime.label]))).toEqual({ machine: "desk", other: "dev (desk)" })
      expect(states.at(-1)).toBe("idle")
    } finally {
      unsubscribe()
      await client.forget("other")
    }
  })

  test("pairing again with a listed machine keeps its projects and what they say until its first report", async () => {
    const { client } = await openClient(selected)
    const ask = spyOn(creating, "controlProject").mockResolvedValue("waiting")
    const pair = spyOn(pairing, "pairDevice").mockResolvedValue({ ...paired, label: "Machine again" })
    restores.push(() => pair.mockRestore(), () => ask.mockRestore())
    const machine = { ...live, id: "machine", protocolVersion: 133 }
    watches[0]![3]([machine, live])
    await client.releaseProject(selected, "request")
    const controls = [{ selection: selected, status: "waiting" as const }]
    expect(client.snapshot().controls).toEqual(controls)
    const asked = ask.mock.calls.length
    const seen: (readonly Placement[])[] = []
    const unsubscribe = client.onChange((snapshot) => seen.push(snapshot.runtimes[0]!.placements))
    await client.pair("https://remote.example/#p=code")
    expect(seen.every((placements) => placements.length === 2)).toBe(true)
    expect(client.snapshot().runtimes[0]).toMatchObject({ label: "Machine again", presence: "watching", placements: [machine, live] })
    expect(client.snapshot().controls).toEqual(controls)
    // The new pairing follows the release that the old one followed.
    expect(ask.mock.calls.length).toBe(asked + 1)
    watches.at(-1)![3]([machine])
    expect(client.snapshot().runtimes[0]?.placements).toEqual([machine])
    unsubscribe()
  })
  test("a failed pairing carries the reason in the snapshot and the rejection", async () => {
    const { client, stored } = await openClient(selected)
    const pair = spyOn(pairing, "pairDevice").mockRejectedValue(new Error("This pairing code has expired. Show a new one on the machine."))
    restores.push(() => pair.mockRestore())
    await expect(client.pair("https://remote.example/#p=old")).rejects.toThrow("This pairing code has expired")
    expect(client.snapshot().pairing).toEqual({ status: "failed", message: "This pairing code has expired. Show a new one on the machine." })
    expect(stored.runtimes).toEqual([paired])
  })
})

describe("relay client close", () => {
  test("stops watching every machine, ends a parked wake, and dials nothing after a watch ends", async () => {
    const closed = mock(() => {})
    const { client } = await openClient(selected, {}, closed)
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([dormant])
    const attach = spyOn(channel, "attachDeviceChannel").mockRejectedValueOnce(new channel.RelayRefusal("runtime_starting"))
    restores.push(() => attach.mockRestore())
    const starting = nextChange(client, (snapshot) => snapshot.start?.status === "starting")
    const run = runSocket(client)
    await starting
    client.close()
    expect(closed).toHaveBeenCalledTimes(1)
    expect(Exit.isFailure(await run)).toBe(true)
    watches[0]![4]("error")
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(watches).toHaveLength(1)
  })
})

describe("picker states", () => {
  const machine = (overrides: Partial<RemoteRuntimeSummary>): RemoteRuntimeSummary => ({ runtimeId: "r1", label: "desk", relay: "wss://relay", placements: [], presence: "online", ...overrides })
  const snapshot = (overrides: Partial<MachinePickerSnapshot>): MachinePickerSnapshot => ({ deviceLabel: "phone", runtimes: [], selected: undefined, pairing: { status: "idle" }, ...overrides })
  const pick = { runtimeId: "r1", placementId: "p1" }
  const open: Placement = { ...live, id: "p1" }

  test("shows the picker when nothing is chosen or the chosen machine is no longer paired", () => {
    expect(needsRuntime(snapshot({ runtimes: [machine({ placements: [open] })] }))).toBe(true)
    expect(needsRuntime(snapshot({ selected: pick, runtimes: [] }))).toBe(true)
  })

  test("lists the machine placement as an offer to create a project, never as a project", () => {
    const offer: Placement = { ...live, id: "r1", projectLabel: "desk" }
    expect(canCreateProject(machine({ placements: [offer, open] }))).toBe(true)
    expect(canCreateProject(machine({ placements: [open] }))).toBe(false)
    expect(projectPlacements(machine({ placements: [offer, open] }))).toEqual([open])
    // A machine with no project yet is awake and offers to create one.
    expect(machineStatus(machine({ placements: [offer] }))).toEqual({ kind: "awake", open: 0 })
  })

  test("names a machine checking, offline, or awake with its open projects", () => {
    expect(machineStatus(machine({ presence: "watching" }))).toEqual({ kind: "checking" })
    expect(machineStatus(machine({ presence: "offline" }))).toEqual({ kind: "offline" })
    expect(machineStatus(machine({ presence: "unpaired" }))).toEqual({ kind: "unpaired" })
    expect(machineStatus(machine({ placements: [{ ...open, state: "dormant" }] }))).toEqual({ kind: "awake", open: 0 })
    expect(machineStatus(machine({ placements: [open, { ...open, id: "p2" }, { ...open, id: "p3", state: "dormant" }] }))).toEqual({ kind: "awake", open: 2 })
  })

  // The fault notice of a page that reaches the machine through the relay
  // names it, and says it is asleep exactly when its row says so.
  test("names the chosen machine for a fault notice, offline exactly when its row says asleep", () => {
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ placements: [open] })] }))).toEqual({ machine: "desk", offline: false })
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ presence: "offline" })] }))).toEqual({ machine: "desk", offline: true })
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ presence: "watching" })] }))).toEqual({ machine: "desk", offline: false })
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ presence: "unpaired" })] }))).toEqual({ machine: "desk", offline: false, unpaired: true })
    expect(selectedMachine(snapshot({ runtimes: [machine({ placements: [open] })] }))).toBeUndefined()
  })

  // A machine that is awake lists the chosen project asleep, starting, or
  // failed, and the page shows that list. The notice states the same state
  // from the same rule, and never that the machine does not answer.
  test("names the chosen project's state for a fault notice exactly as its row states it, while no runtime serves it", () => {
    const dormant: Placement = { ...open, state: "dormant" }
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ placements: [dormant] })] }))).toEqual({ machine: "desk", offline: false, project: { name: "Project", status: "asleep" } })
    expect(selectedMachine(snapshot({ selected: pick, start: { selection: pick, status: "starting" }, runtimes: [machine({ placements: [dormant] })] }))).toEqual({ machine: "desk", offline: false, project: { name: "Project", status: "starting" } })
    expect(selectedMachine(snapshot({ selected: pick, start: { selection: pick, status: "failed" }, runtimes: [machine({ placements: [dormant] })] }))).toEqual({ machine: "desk", offline: false, project: { name: "Project", status: "failed" } })
  })

  // An awake machine that lists other projects but not the chosen one, as
  // during a start or a stop of the machine, shows no row for it. The
  // notice says that, and never that the awake machine does not answer.
  test("names the chosen project as not offered while the awake machine lists no row for it", () => {
    const other: Placement = { ...open, id: "p2", projectLabel: "Other", state: "dormant" }
    expect(selectedMachine(snapshot({ selected: pick, runtimes: [machine({ placements: [other] })] }))).toEqual({ machine: "desk", offline: false, project: { status: "unlisted" } })
  })

  test("a start never overrides an open project or a different selection", () => {
    const dormant: Placement = { ...open, state: "dormant" }
    expect(projectStatus(snapshot({ start: { selection: pick, status: "starting" } }), "r1", open)).toBe("open")
    expect(projectStatus(snapshot({ start: { selection: { runtimeId: "r1", placementId: "p2" }, status: "starting" } }), "r1", dormant)).toBe("asleep")
    expect(projectStatus(snapshot({ start: { selection: pick, status: "starting" } }), "r2", dormant)).toBe("asleep")
  })
})
