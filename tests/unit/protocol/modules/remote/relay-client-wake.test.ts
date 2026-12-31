import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test"
import { Effect, Exit, Fiber, Stream } from "effect"
import { Socket } from "effect/socket"

import * as channel from "../../../../../src/protocol/modules/remote/relay-channel.js"
import { creationOn, projectStatus } from "../../../../../src/protocol/modules/remote/machine-picker.js"
import * as creating from "../../../../../src/protocol/modules/remote/project-creation.js"
import * as pairing from "../../../../../src/protocol/modules/remote/relay-pairing.js"
import type { Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { closeClients, endedChannel, live, nextChange, openClient, paired, restores, runSocket, selected, watches } from "./relay-client-fixture.js"

afterEach(closeClients)

describe("relay client wake", () => {
  test("a restored selection survives presence gaps and late removal answers cannot undo a new choice", async () => {
    const { client, stored, resolveLegacy } = await openClient(selected)
    const machine = { ...live, id: selected.runtimeId, protocolVersion: 137 }
    const report = watches[0]![3]
    const delayed = Promise.withResolvers<creating.ProjectState>()
    const stale = Promise.withResolvers<creating.ProjectState>()
    using ask = spyOn(creating, "controlProject").mockResolvedValueOnce("closed").mockReturnValueOnce(stale.promise).mockReturnValueOnce(delayed.promise)
    report([machine])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(ask.mock.calls[0]?.slice(1)).toEqual([live.id, "status", "confirm"])
    expect(stored.selection).toEqual(selected)
    report([machine, live])
    const next = { ...live, id: "next" }
    report([machine, next])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(resolveLegacy).toHaveBeenCalledTimes(1)
    expect(ask).toHaveBeenCalledTimes(2)
    report([machine, live, next])
    stale.resolve("untracked")
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stored.selection).toEqual(selected)
    report([machine, next])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(ask).toHaveBeenCalledTimes(3)
    client.select({ runtimeId: selected.runtimeId, placementId: next.id })
    delayed.resolve("untracked")
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stored.selection?.placementId).toBe(next.id)
  })

  test("stop tracking needs a capable machine and clears only a confirmed removal, not a presence gap", async () => {
    const { client, stored } = await openClient(selected)
    const machine = { ...live, id: selected.runtimeId, protocolVersion: 136 }
    using ask = spyOn(creating, "controlProject").mockResolvedValueOnce("waiting")
    watches[0]![3]([machine, live])
    expect(client.snapshot().runtimes[0]?.stopTracking).toBeUndefined()
    await client.releaseProject(selected, "stopTracking")
    expect(ask).not.toHaveBeenCalled()
    const capable = { ...machine, protocolVersion: 137 }
    watches[0]![3]([capable, live])
    expect(client.snapshot().runtimes[0]?.stopTracking).toBe(true)
    const request = client.releaseProject(selected, "stopTracking")
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "request", stopTracking: true }])
    await request
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "waiting", stopTracking: true }])
    const answer = Promise.withResolvers<creating.ProjectState>()
    ask.mockReturnValueOnce(answer.promise)
    watches[0]![3]([capable])
    expect(ask.mock.calls.at(-1)?.slice(1)).toEqual([selected.placementId, "status", "confirm"])
    expect(client.snapshot().selected).toEqual(selected)
    const changed = mock((_placementChanged: boolean) => {})
    client.onSelectionChange(changed)
    const cleared = nextChange(client, frame => !frame.selected)
    answer.resolve("untracked")
    await cleared
    expect(client.snapshot().controls).toBeUndefined()
    expect(stored.selection).toBeUndefined()
    expect(changed.mock.calls).toEqual([[true]])
  })

  test("a second capable picker recognizes a pending removal and can cancel it", async () => {
    const { client, stored } = await openClient(selected)
    watches[0]![3]([{ ...live, id: selected.runtimeId, protocolVersion: 137 }, live])
    using ask = spyOn(creating, "controlProject").mockResolvedValueOnce("removing").mockResolvedValueOnce("open")
    await client.refreshRelease(selected)
    expect(ask.mock.calls[0]?.slice(1)).toEqual([live.id, "status", "discover"])
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "waiting", stopTracking: true }])
    await client.releaseProject(selected, "cancel")
    expect(ask.mock.calls[1]?.slice(1)).toEqual([live.id, "cancel", "confirm"])
    expect(client.snapshot().controls).toBeUndefined()
    expect(stored.selection).toEqual(selected)
  })

  test("a lost stop reply keeps its intent on status and retry without clearing a later choice", async () => {
    const { client, stored } = await openClient(selected)
    const machine = { ...live, id: selected.runtimeId, protocolVersion: 137 }
    watches[0]![3]([machine, { ...live, state: "dormant" }])
    using ask = spyOn(creating, "controlProject").mockRejectedValueOnce(new Error("No reply"))
      .mockRejectedValueOnce(new creating.ProjectControlFailure("Not removed")).mockResolvedValueOnce("untracked")
    await client.releaseProject(selected, "stopTracking")
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "failed", stopTracking: true })
    await client.releaseProject(selected, "status")
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "retry", stopTracking: true })
    const next = { ...selected, placementId: "next" }
    ask.mockResolvedValueOnce("closed")
    const retry = client.releaseProject(selected, "stopTracking")
    client.select(next)
    await retry
    expect(ask.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      [live.id, "stopTracking"], [live.id, "status"], [live.id, "stopTracking"], [next.placementId, "status"],
    ])
    expect(client.snapshot().controls).toBeUndefined()
    expect(client.snapshot().runtimes[0]?.placements).toEqual([machine])
    await expect(client.openProject(selected)).rejects.toThrow("still offers")
    expect(stored.selection).toEqual(next)
  })

  test("a confirmed release asks its machine for destinations without opening either lane", async () => {
    const { client, stored } = await openClient(undefined)
    const machine = { ...live, id: "machine", protocolVersion: 135 }
    watches[0]![3]([machine, live])
    using control = spyOn(creating, "controlProject").mockResolvedValue("released")
    using attach = spyOn(channel, "attachDeviceChannel").mockRejectedValue(new Error("offline"))
    await client.releaseProject(selected, "request")
    expect(attach.mock.calls.map(([, runtime, placement]) => [runtime, placement])).toEqual([["machine", "machine"]])
    expect(control).toHaveBeenCalledTimes(1)
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "released" }])
    expect(stored.selection).toBeUndefined()
  })

  test("cold discovery uses the paired destination id, not labels, and only a tap spends an offer", async () => {
    const { client, stored } = await openClient(undefined)
    const target = { runtimeId: "peer", lane: "dev" } as const
    using _pair = spyOn(pairing, "pairDevice").mockResolvedValueOnce({ ...paired, runtimeId: "other" }).mockResolvedValueOnce({ ...paired, runtimeId: target.runtimeId })
    await client.pair("https://remote.example/#p=first")
    await client.pair("https://remote.example/#p=second")
    const machine = { ...live, id: selected.runtimeId, protocolVersion: 135 }
    const dormant = { ...live, state: "dormant" } as const
    watches[0]![3]([{ ...machine, protocolVersion: 134 }, dormant])
    watches[1]![3]([{ ...machine, id: "other" }])
    watches[2]![3]([{ ...machine, id: target.runtimeId, protocolVersion: 134 }])
    using discover = spyOn(creating, "discoverReleasedProjects").mockResolvedValue({
      released: [selected.placementId], destination: { ...target, eligible: [selected.placementId] },
    })
    using offer = spyOn(creating, "offerProject").mockResolvedValue({ ...target, ticket: "one" })
    using consume = spyOn(creating, "consumeProjectOffer").mockResolvedValue("opened")
    const refresh = () => client.refreshTransfers(selected.runtimeId)
    await refresh()
    expect(discover).not.toHaveBeenCalled()
    // A reply about a dormant row cannot turn a subsequent live row back into a release.
    watches[0]![3]([machine, dormant])
    const late = refresh()
    watches[0]![3]([machine, live])
    await late
    expect(client.snapshot().controls).toBeUndefined()
    watches[0]![3]([machine, dormant, { ...dormant, id: "same-label" }])
    await refresh()
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "released" }])
    watches[2]![3]([{ ...machine, id: target.runtimeId }])
    await refresh()
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "released", destination: target }])
    expect(offer).not.toHaveBeenCalled()
    offer.mockResolvedValueOnce({ ...target, runtimeId: "other", ticket: "changed" })
    await expect(client.openInOtherLane(selected)).rejects.toThrow("pairing changed")
    expect(consume).not.toHaveBeenCalled()
    expect(client.snapshot().controls?.[0]?.message).toContain("pairing changed")
    discover.mockResolvedValueOnce({ released: [selected.placementId] })
    await refresh()
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "released" }])
    await refresh()
    using _open = spyOn(creating, "controlProject").mockRejectedValue(new Error("Could not open"))
    const opening = client.openProject(selected)
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "open", destination: target })
    await expect(opening).rejects.toThrow("Could not open")
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "openFailed", destination: target })
    discover.mockResolvedValueOnce({ released: [selected.placementId] })
    await refresh()
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "openFailed", message: "Could not open" }])
    await refresh()
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "openFailed", message: "Could not open", destination: target })
    expect(await client.openInOtherLane(selected)).toEqual({ runtimeId: target.runtimeId, placementId: "opened" })
    expect(consume.mock.calls.map(([address, ticket]) => [address.runtimeId, ticket])).toEqual([["peer", "one"]])
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "released" }])
    expect(stored.selection).toBeUndefined()

    await refresh()
    offer.mockRejectedValueOnce(new Error("Already open"))
    const refused = client.openInOtherLane(selected)
    watches[0]![3]([machine, live])
    await expect(refused).rejects.toThrow("Already open")
    expect(client.snapshot().controls).toBeUndefined()
  })

  test("a released selection never wakes on redial and can still open deliberately", async () => {
    const { client, stored } = await openClient(selected)
    const machine = { ...live, id: "machine", protocolVersion: 133 }
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([machine, dormant])
    using attach = spyOn(channel, "attachDeviceChannel").mockRejectedValueOnce(new channel.RelayRefusal("runtime_unavailable")).mockResolvedValue(endedChannel())
    using ask = spyOn(creating, "controlProject").mockResolvedValueOnce("released").mockResolvedValueOnce("open")
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(Exit.isFailure(await runSocket(client))).toBe(true)
      expect(client.snapshot().start?.message).toContain("Released")
    }
    expect(attach).toHaveBeenCalledTimes(1)
    expect(stored.selection).toEqual(selected)
    await client.openProject(selected)
    expect(client.snapshot().controls).toBeUndefined()
    expect(ask.mock.calls.map(([, id, action]) => [id, action])).toEqual([["project", "status"], ["project", "open"]])
    watches[0]![3]([machine, live])
    client.select(selected)
    await runSocket(client)
    expect(attach).toHaveBeenCalledTimes(2)
  })

  test("confirmed release clears the other lane's stale Open conflict but keeps unrelated errors", async () => {
    const { client } = await openClient(undefined)
    const dev = { runtimeId: "dev", placementId: "other-id" }
    const unrelated = { ...dev, placementId: "unrelated" }
    using _pair = spyOn(pairing, "pairDevice").mockResolvedValue({ ...paired, runtimeId: dev.runtimeId })
    await client.pair("https://remote.example/#p=code")
    const machine = { ...live, id: "machine", protocolVersion: 133 }
    const dormant: Placement = { ...live, id: dev.placementId, projectLabel: "Dev project", state: "dormant" }
    watches[0]![3]([machine, live])
    watches[1]![3]([{ ...machine, id: dev.runtimeId }, dormant, { ...dormant, id: unrelated.placementId }])
    const conflict = "Release this project from installed Flywheel first."
    const unrelatedMessage = "This project is open in the editor."
    using ask = spyOn(creating, "controlProject")
      .mockRejectedValueOnce(new creating.ProjectControlFailure(conflict, { reason: "held" }))
      .mockRejectedValueOnce(new creating.ProjectControlFailure(unrelatedMessage))
      .mockResolvedValueOnce("waiting")
      .mockResolvedValueOnce("released")
    await expect(client.openProject(dev)).rejects.toThrow(conflict)
    await expect(client.openProject(unrelated)).rejects.toThrow(unrelatedMessage)
    await client.releaseProject(selected, "request")
    expect(client.snapshot().controls).toContainEqual(expect.objectContaining({ selection: dev, status: "openFailed", message: conflict }))
    await client.refreshRelease(selected)
    expect(client.snapshot().controls).toEqual([
      { selection: selected, status: "released" },
      { selection: unrelated, status: "openFailed", message: unrelatedMessage },
    ])
    expect(ask).toHaveBeenCalledTimes(4)
  })

  test("a lost release reply checks status without replaying or switching projects, and follows waiting through close", async () => {
    const { client, stored } = await openClient(undefined)
    using ask = spyOn(creating, "controlProject").mockRejectedValueOnce(new Error("The machine stopped answering.")).mockRejectedValueOnce(new Error("No reply")).mockResolvedValueOnce("waiting").mockResolvedValueOnce("released")
    const machine = { ...live, id: "machine", protocolVersion: 133 }
    watches[0]![3]([{ ...machine, protocolVersion: 132 }, live])
    await client.releaseProject(selected, "request")
    expect(client.snapshot().controls?.[0]?.message).toContain("Update")
    expect(ask).not.toHaveBeenCalled()
    watches[0]![3]([machine, live])
    await client.releaseProject(selected, "request")
    expect(client.snapshot().controls?.[0]?.message).toContain("stopped answering")
    await client.releaseProject(selected, "status")
    expect(client.snapshot().controls?.[0]).toMatchObject({ status: "failed", message: "No reply" })
    await client.releaseProject(selected, "status")
    expect(client.snapshot().controls).toEqual([{ selection: selected, status: "waiting" }])
    const released = nextChange(client, (frame) => frame.controls?.[0]?.status === "released")
    watches[0]![3]([machine, { ...live, state: "dormant" }])
    await released
    expect(ask.mock.calls.map((call) => call[2])).toEqual(["request", "status", "status", "status"])
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ relay: paired.relay, runtimeId: paired.runtimeId, runtimePublicKey: paired.publicKey })
    expect(client.snapshot().selected).toBeUndefined()
    expect(stored.selection).toBeUndefined()
  })

  test("a second picker quietly discovers waiting and follows a live project through lost replies, failure and cancellation", async () => {
    const machine = { ...live, id: "machine", protocolVersion: 133 }
    using ask = spyOn(creating, "controlProject").mockResolvedValue("waiting")
    const { client: first } = await openClient(undefined)
    watches[0]![3]([machine, live])
    await first.releaseProject(selected, "request")
    first.close()
    const { client } = await openClient(undefined)
    watches[0]![3]([machine, live])
    expect(ask).toHaveBeenCalledTimes(1)
    ask.mockRejectedValueOnce(new Error("No reply"))
    await client.refreshRelease(selected)
    expect(client.snapshot().controls).toBeUndefined()
    jest.useFakeTimers()
    try {
      const checking = client.refreshRelease(selected)
      expect(client.snapshot().controls).toBeUndefined()
      await checking
      expect(client.snapshot().controls?.[0]?.status).toBe("waiting")
      ask.mockRejectedValueOnce(new Error("No reply"))
      jest.advanceTimersByTime(10_000)
      await Promise.resolve()
      expect(client.snapshot().controls?.[0]?.status).toBe("waiting")
      ask.mockRejectedValueOnce(new creating.ProjectControlFailure("Write failed"))
      jest.advanceTimersByTime(10_000)
      await Promise.resolve()
      expect(client.snapshot().controls?.[0]).toMatchObject({ status: "retry", message: "Write failed" })
      await client.releaseProject(selected, "request")
      ask.mockResolvedValueOnce("open")
      jest.advanceTimersByTime(10_000)
      await Promise.resolve()
      expect(client.snapshot().controls).toBeUndefined()
      const delayed = Promise.withResolvers<"waiting">()
      ask.mockImplementationOnce(() => delayed.promise).mockResolvedValueOnce("released")
      const oldStatus = client.refreshRelease(selected)
      await client.releaseProject(selected, "request")
      delayed.resolve("waiting")
      await oldStatus
      expect(client.snapshot().controls?.[0]?.status).toBe("released")
      const calls = ask.mock.calls.length
      jest.advanceTimersByTime(60_000)
      expect(ask).toHaveBeenCalledTimes(calls)
    } finally { jest.useRealTimers() }
  })

  test("an asleep project shows starting, waits for presence to report it open, and attaches to it", async () => {
    const { client } = await openClient(selected)
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 133 }, dormant])
    using ask = spyOn(creating, "controlProject").mockResolvedValue("open")
    const attach = spyOn(channel, "attachDeviceChannel")
      .mockImplementationOnce(async (...args) => {
        await args[4]?.(new AbortController().signal)
        throw new channel.RelayRefusal("runtime_starting")
      })
      .mockResolvedValueOnce(endedChannel())
    restores.push(() => attach.mockRestore())
    const starting = nextChange(client, (snapshot) => snapshot.start?.status === "starting")
    const run = runSocket(client)
    const shown = await starting
    expect(projectStatus(shown, "machine", dormant)).toBe("starting")
    expect(ask).not.toHaveBeenCalled()
    expect(attach).toHaveBeenCalledTimes(1)
    watches[0]![3]([live])
    await run
    expect(attach).toHaveBeenCalledTimes(2)
    expect(attach.mock.calls[1]?.slice(0, 3)).toEqual(["wss://relay.example", "machine", "project"])
    expect(client.snapshot().start).toBeUndefined()
  })

  test("an interrupted wake closes its channel, and choosing the attached project again keeps the healthy one", async () => {
    const { client } = await openClient(selected)
    watches[0]![3]([{ ...live, state: "dormant" }])
    const signals: (AbortSignal | undefined)[] = []
    let refuse = false
    const waking = Promise.withResolvers<void>()
    const dialledAgain = Promise.withResolvers<void>()
    using _attach = spyOn(channel, "attachDeviceChannel").mockImplementation(async (...args) => {
      signals.push(args[5])
      if (signals.length === 3) dialledAgain.resolve()
      if (signals.length === 1) {
        waking.resolve()
        await args[4]!(new AbortController().signal)
      }
      if (refuse) throw new channel.RelayRefusal("runtime_unavailable")
      return { ...endedChannel(), streams: { ...endedChannel().streams, readable: new ReadableStream() } }
    })
    const attempt = () => Effect.runFork(Effect.gen(function*() {
      yield* Stream.runDrain(Socket.toStream(yield* Socket.Socket))
    }).pipe(Effect.provide(client.socket)))
    const first = attempt()
    await waking.promise
    await Effect.runPromise(Fiber.interrupt(first))
    expect(signals[0]?.aborted).toBe(true)
    // The next attempt dials again, so it hears at once that the start failed.
    refuse = true
    expect(Exit.isFailure(await runSocket(client))).toBe(true)
    expect(client.snapshot().start?.status).toBe("failed")
    refuse = false
    watches[0]![3]([live])
    const second = attempt()
    try {
      await dialledAgain.promise
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      client.select(selected)
      expect(signals[2]?.aborted).toBe(false)
    } finally { await Effect.runPromise(Fiber.interrupt(second)) }
  })

  test("a project the machine could not start after starting says so, and choosing it again clears the failure", async () => {
    const { client } = await openClient(selected)
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([{ ...live, id: "machine", protocolVersion: 133 }, dormant])
    using ask = spyOn(creating, "controlProject").mockRejectedValueOnce(new Error("No reply"))
    const opening = Promise.withResolvers<channel.DeviceChannel>()
    const called = Promise.withResolvers<void>()
    const attach = spyOn(channel, "attachDeviceChannel").mockImplementationOnce((...args) => {
      void args[4]?.(new AbortController().signal).catch(() => {})
      called.resolve()
      return opening.promise
    })
    restores.push(() => attach.mockRestore())
    const run = runSocket(client)
    await called.promise
    const starting = projectStatus(client.snapshot(), "machine", dormant)
    opening.reject(new channel.RelayRefusal("runtime_unavailable"))
    const exit = await run
    expect(starting).toBe("starting")
    expect(ask.mock.calls[0]?.[2]).toBe("status")
    expect(Exit.isFailure(exit)).toBe(true)
    expect(client.snapshot().start).toEqual({ selection: selected, status: "failed" })
    expect(projectStatus(client.snapshot(), "machine", dormant)).toBe("failed")
    client.select(selected)
    expect(client.snapshot().start).toBeUndefined()
    expect(projectStatus(client.snapshot(), "machine", dormant)).toBe("asleep")
  })

  test.each(["waiting", "handshake", "refusal"] as const)("selection replacement during %s prevents the old wake from replacing the new start", async (stage) => {
    const { client } = await openClient(selected)
    watches[0]![3]([{ ...live, state: "dormant" }])
    const opening = Promise.withResolvers<channel.DeviceChannel>()
    const called = Promise.withResolvers<void>()
    let startWake: ((signal: AbortSignal) => Promise<void>) | undefined
    let waiting: Promise<void> | undefined
    let wakeClosed = false
    const attach = spyOn(channel, "attachDeviceChannel").mockImplementationOnce((...args) => {
      startWake = args[4]
      if (stage === "waiting") {
        waiting = startWake!(new AbortController().signal).finally(() => { wakeClosed = true })
        void waiting.catch((cause: unknown) => opening.reject(cause))
      }
      called.resolve()
      return opening.promise
    })
    restores.push(() => attach.mockRestore())
    const run = runSocket(client)
    await called.promise
    client.select({ runtimeId: "machine", placementId: "other" })
    if (stage === "handshake") {
      waiting = Promise.resolve().then(() => startWake!(new AbortController().signal)).finally(() => { wakeClosed = true })
      void waiting.catch((cause: unknown) => opening.reject(cause))
    }
    try {
      // Cancellation settles the retained channel instead of waiting for presence.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      if (stage !== "refusal") expect(wakeClosed).toBe(true)
      opening.reject(new channel.RelayRefusal("runtime_unavailable"))
      expect(Exit.isFailure(await run)).toBe(true)
      expect(client.snapshot().selected?.placementId).toBe("other")
      expect(client.snapshot().start).toBeUndefined()
    } finally {
      client.close()
      opening.reject(new Error("test ended"))
      await run
    }
  })

  test("a project that does not report open within the start window says Flywheel could not open it", async () => {
    const { client } = await openClient(selected)
    const dormant: Placement = { ...live, state: "dormant" }
    watches[0]![3]([dormant])
    const attach = spyOn(channel, "attachDeviceChannel").mockRejectedValueOnce(new channel.RelayRefusal("runtime_starting"))
    restores.push(() => attach.mockRestore())
    jest.useFakeTimers()
    try {
      const starting = nextChange(client, (snapshot) => snapshot.start?.status === "starting")
      const run = runSocket(client)
      await starting
      jest.advanceTimersByTime(89_999)
      expect(projectStatus(client.snapshot(), "machine", dormant)).toBe("starting")
      jest.advanceTimersByTime(1)
      expect(projectStatus(client.snapshot(), "machine", dormant)).toBe("failed")
      expect(Exit.isFailure(await run)).toBe(true)
      expect(attach).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  test("a parked attach follows the first selection without reconnecting and later choices report project changes", async () => {
    const { client, stored } = await openClient(undefined)
    const attach = spyOn(channel, "attachDeviceChannel").mockResolvedValue(endedChannel())
    restores.push(() => attach.mockRestore())
    const selectionChanges = mock((_placementChanged: boolean) => {})
    const unsubscribe = client.onSelectionChange(selectionChanges)
    try {
      const run = runSocket(client)
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(attach).not.toHaveBeenCalled()
      client.select(selected)
      watches.at(-1)![3]([live])
      await run
      expect(attach.mock.calls[0]?.slice(0, 3)).toEqual(["wss://relay.example", "machine", "project"])
      expect(selectionChanges).not.toHaveBeenCalled()
      // Choosing the same project again asks again on the same project.
      client.select(selected)
      expect(selectionChanges.mock.calls).toEqual([[false]])
      client.select({ runtimeId: "machine", placementId: "other" })
      expect(selectionChanges.mock.calls).toEqual([[false], [true]])
      expect(stored.selection).toEqual({ runtimeId: "machine", placementId: "other" })
    } finally {
      unsubscribe()
    }
  })
})

describe("relay client project creation", () => {
  test("with nothing chosen, shows cloning, then opening, then chooses the new project and attaches once presence reports it open", async () => {
    const { client, stored } = await openClient(undefined)
    const created = { placementId: "created", projectLabel: "tool" }
    const opened = Promise.withResolvers<creating.CreatedProject>()
    const request = spyOn(creating, "requestProjectCreation").mockImplementation(async (asked) => {
      asked.onOpening(created)
      return opened.promise
    })
    const attach = spyOn(channel, "attachDeviceChannel").mockResolvedValue(endedChannel())
    restores.push(() => request.mockRestore(), () => attach.mockRestore())
    const statuses: (string | undefined)[] = []
    const unsubscribe = client.onChange((snapshot) => statuses.push(creationOn(snapshot, "machine")?.status))
    try {
      const creation = client.createProject("machine", " owner/tool ")
      expect(request.mock.calls[0]?.[0]).toMatchObject({ relay: "wss://relay.example", runtimeId: "machine", repository: "owner/tool" })
      expect(client.snapshot().creation).toEqual({ runtimeId: "machine", repository: "owner/tool", status: "opening", projectLabel: "tool" })
      opened.resolve(created)
      await creation
      expect(statuses).toEqual(["cloning", "opening", undefined])
      const chosen = { runtimeId: "machine", placementId: "created" }
      expect(client.snapshot().selected).toEqual(chosen)
      expect(stored.selection).toEqual(chosen)
      // Presence may not list the new project yet: the row says it is
      // starting, and the attach waits for it to report open.
      const fresh: Placement = { ...live, id: "created", projectLabel: "tool" }
      expect(projectStatus(client.snapshot(), "machine", { ...fresh, state: "dormant" })).toBe("starting")
      const run = runSocket(client)
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(attach).not.toHaveBeenCalled()
      watches.at(-1)![3]([live, fresh])
      await run
      expect(attach.mock.calls[0]?.slice(0, 3)).toEqual(["wss://relay.example", "machine", "created"])
      expect(client.snapshot().start).toBeUndefined()
    } finally {
      unsubscribe()
    }
  })

  test("a project on screen, or one the person chose during the clone, stays chosen when the new project opens", async () => {
    const { client, stored } = await openClient(selected)
    const pending: PromiseWithResolvers<creating.CreatedProject>[] = []
    const request = spyOn(creating, "requestProjectCreation").mockImplementation(() => {
      const opened = Promise.withResolvers<creating.CreatedProject>()
      pending.push(opened)
      return opened.promise
    })
    restores.push(() => request.mockRestore())
    const selectionChanges = mock((_placementChanged: boolean) => {})
    const unsubscribe = client.onSelectionChange(selectionChanges)
    try {
      const onScreen = client.createProject("machine", "owner/tool")
      pending[0]!.resolve({ placementId: "created", projectLabel: "tool" })
      // The new project is the host's to choose: it is answered, not chosen.
      expect(await onScreen).toEqual({ runtimeId: "machine", placementId: "created" })
      expect(client.snapshot().selected).toEqual(selected)
      expect(client.snapshot().creation).toBeUndefined()
      expect(selectionChanges).not.toHaveBeenCalled()

      const chosenMeanwhile = client.createProject("machine", "owner/other")
      const other = { runtimeId: "machine", placementId: "other" }
      client.select(other)
      pending[1]!.resolve({ placementId: "created-other", projectLabel: "other" })
      await chosenMeanwhile
      expect(client.snapshot().selected).toEqual(other)
      expect(client.snapshot().start).toBeUndefined()
      expect(stored.selection).toEqual(other)
      expect(selectionChanges.mock.calls).toEqual([[true]])
    } finally {
      unsubscribe()
    }
  })

  test("a creation the machine refuses carries its reason, and a repository this device cannot read never reaches the machine", async () => {
    const { client } = await openClient(selected)
    const request = spyOn(creating, "requestProjectCreation").mockRejectedValue(new Error("The machine could not read owner/private."))
    restores.push(() => request.mockRestore())
    await expect(client.createProject("machine", "owner/private")).rejects.toThrow("could not read owner/private")
    expect(client.snapshot().creation).toEqual({ runtimeId: "machine", repository: "owner/private", status: "failed", message: "The machine could not read owner/private." })
    expect(client.snapshot().selected).toEqual(selected)
    await expect(client.createProject("machine", "/home/person/secret")).rejects.toThrow("Name a repository as owner/repo")
    expect(request).toHaveBeenCalledTimes(1)
    expect(client.snapshot().creation?.status).toBe("failed")
  })
})
