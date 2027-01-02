import { expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync, renameSync } from "node:fs"
import { join } from "node:path"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createAccountRelayService } from "../../../../../src/orchestration/modules/remote/account-relay-service.js"
import { NO_KEEP_AWAKE } from "../../../../../src/orchestration/modules/remote/keep-awake.js"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import * as serving from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import * as pairing from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import { createAccountProjectClone } from "../../../../../src/orchestration/app-service/account/project-management/account-project-clone.js"
import { ensureRemoteIdentity } from "../../../../../src/orchestration/modules/remote/pairing/remote-identity.js"
import { ProjectControlFailure, readProjectOffers, addOfferedProject, consumeProjectOffer, controlProject, discoverReleasedProjects, offerProject, decodeMachineRequest, requestProjectCreation, resolveLegacyPlacement, type CreatedProject, type ProjectOffer } from "../../../../../src/protocol/modules/remote/project-creation.js"
import { attachDeviceChannel } from "../../../../../src/protocol/modules/remote/relay-channel.js"
import { toBase64Url } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { projectAt, accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { startRelayStub } from "./relay-stub.js"
import { machineName } from "../../../../../src/orchestration/modules/remote/pairing/remote-pairing-exchange.js"
import { createProjectStates } from "../../../../../src/orchestration/app-service/account/known/project-states.js"
import { openTerminalDeviceStore } from "../../../../../src/orchestration/modules/remote/terminal/terminal-device-store.js"
import { createRelayClient } from "../../../../../src/protocol/modules/remote/relay-client.js"
import { deviceIdentity } from "../../../../../src/protocol/modules/remote/relay-device.js"
import { deviceIdentity as makeDevice, waitFor } from "./_remote-device-fixtures.js"

const temporary = temporaryDirectories()

test("a paired device creates, releases, lists, reopens and forgets a project over sealed channels", async () => {
  const stub = startRelayStub()
  const home = realpathSync(temporary("flywheel-account-relay-create-"))
  const userDataRoot = join(home, ".flywheel")
  const projectsRoot = join(home, "flywheel-projects")
  const phone = await openTerminalDeviceStore(temporary("relay-device-"), "Laptop")
  const device = deviceIdentity(phone.device)
  const identity = await ensureRemoteIdentity(userDataRoot, "installed")
  await pairing.mutateRemotePairingStore(userDataRoot, "installed", (store) => {
    store.relayUrl = stub.url
    store.devices = [{ id: device.deviceId, label: "Laptop", publicKey: toBase64Url(device.publicKey), pairedAt: 0 }]
  })
  const registry = createAccountProjectRegistry(accountAt(userDataRoot))
  const git = fakeOwnedCommandRunner(async (command) => {
    mkdirSync(join(command.at(-1) ?? "", ".git"), { recursive: true })
    return ownedCommandResult()
  })
  const projectClone = createAccountProjectClone({ projectsRoot, registry, run: git.run, searchPath: () => undefined })
  const opened: string[] = []
  let idle = false
  let refuseClose = true
  const projects = createAccountService<{ dispose(): Promise<void> }>({
    reserveIdle: async () => idle ? () => {} : undefined,
    releases: registry.projectReleases("installed"),
    selectDirectories: registry.directories,
    isAt: registry.isAt,
    recordTrustedAttach: () => {},
    openProject: async (_id, { projectRoot }) => {
      opened.push(projectRoot)
      return { dispose: async () => { if (refuseClose) throw new Error("Close failed") } }
    },
  })
  projects.openAdmission()
  const known = createProjectStates({ registry, service: () => projects, forgotten: () => {} })
  const feeds: AbortSignal[] = []
  let lateWrite: string | undefined
  const title = "private session".repeat(20_000)
  const setProjectColor = mock((_id: string, _slot: number): void => {})
  const webSessions: NonNullable<Parameters<typeof createAccountRelayService>[0]["webSessions"]> = {
    forget: known.forget,
    setProjectColor,
    async serve(write, closed, placement) {
      feeds.push(closed)
      const bytes = new TextEncoder().encode(`${placement?.(registry.list()[0]!.id)}:${title}`)
      await write(bytes)
      if (!closed.aborted) await new Promise<void>((resolve) => closed.addEventListener("abort", () => resolve(), { once: true }))
      // A final write can reach the sealed writer after its only reader left.
      if (feeds.length === 1) lateWrite = await write(bytes).then(() => "sent", () => "ended")
    },
  }
  const { runtimeId } = identity
  await phone.putRuntime({ runtimeId, relay: stub.url, publicKey: toBase64Url(identity.publicKey), label: "Machine", pairedAt: 0 })
  const client = await createRelayClient(phone)
  const entry = { id: crypto.randomUUID(), kind: "listed", name: "tool", heldBy: "dev" } as const
  const callers: string[] = []
  let unreadable = false
  const projectOffers = (caller: string) => {
    callers.push(caller)
    return {
      async read() {
        if (unreadable) throw new Error(projectsRoot)
        return Array.from({ length: 3000 }, () => ({ ...entry, folder: projectsRoot, means: projectsRoot }))
      },
      add: async ({ id }: { id: string }) => id === entry.id
        ? { kind: "added" as const, project: registry.list()[0]!.id }
        : { kind: "refused" as const, reason: "Choose again." },
    }
  }
  const service = createAccountRelayService({ webSessions, projectOffers, userDataRoot, lane: "installed", version: "test", registry, projects, projectClone, keepAwake: NO_KEEP_AWAKE })
  try {
    // A machine with no project yet still offers to create one, under the machine's name.
    await waitFor(() => client.snapshot().runtimes[0]?.placements.some((placement) => placement.id === runtimeId) === true)
    expect(stub.placements(identity.runtimeId)).toEqual([expect.objectContaining({ id: identity.runtimeId, projectLabel: machineName("installed"), state: "live" })])
    const opening: CreatedProject[] = []
    const created = await requestProjectCreation({
      relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device, repository: "owner/tool",
      onOpening: (project) => { opening.push(project) },
    })
    const projectRoot = join(projectsRoot, "tool")
    expect(created).toEqual({ placementId: identity.placementId(projectRoot), projectLabel: "tool" })
    expect(opening).toEqual([created])
    expect(git.calls.map((call) => call.command.slice(-2))).toEqual([["https://github.com/owner/tool.git", projectRoot]])
    expect(opened).toEqual([projectRoot])
    expect(registry.list().map((project) => project.projectRoot)).toEqual([projectRoot])
    // Nothing the device and the machine said crossed the relay in the clear.
    const pumped = new TextDecoder().decode(Buffer.concat(stub.pumped))
    expect(pumped).not.toContain("owner/tool")

    // A device that saved the unkeyed id of an earlier release learns the project's current id, sealed.
    const machine = { relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device }
    const legacy = createHash("sha256").update(projectRoot).digest("base64url")
    expect(await resolveLegacyPlacement(machine, legacy)).toBe(identity.placementId(projectRoot))
    expect(await resolveLegacyPlacement(machine, createHash("sha256").update("/elsewhere").digest("base64url"))).toBeUndefined()
    expect(new TextDecoder().decode(Buffer.concat(stub.pumped))).not.toContain(legacy)

    const signal = new AbortController().signal
    const rows = await client.offersOn(runtimeId)!.read()
    expect(rows).toHaveLength(3000)
    expect(rows.at(-1)).toEqual(entry)
    expect(await addOfferedProject(machine, entry.id, signal)).toEqual({ kind: "added", project: created.placementId })
    expect(service.phoneKeepAwake.held(registry.list()[0]!.id)).toBe(true)
    expect(await addOfferedProject(machine, crypto.randomUUID(), signal)).toEqual({ kind: "refused", reason: "Choose again." })
    expect(callers).toHaveLength(3)
    expect(new Set(callers).size).toBe(1)
    expect(callers[0]).toContain(device.deviceId)
    unreadable = true
    await expect(readProjectOffers(machine, signal)).rejects.toThrow("The machine stopped answering.")
    expect(new TextDecoder().decode(Buffer.concat(stub.pumped))).not.toContain(entry.id)
    expect(() => decodeMachineRequest({ type: "project.add", id: projectRoot })).toThrow()
    expect(() => decodeMachineRequest({ type: "project.add", id: entry.id, path: projectRoot })).toThrow()
    expect(() => decodeMachineRequest({ type: "project.offers", path: projectRoot })).toThrow()
    expect(() => decodeMachineRequest({ type: "account.feed", projectRoot })).toThrow()
    expect(() => decodeMachineRequest({ type: "project.forget", placementId: created.placementId, projectRoot })).toThrow()
    expect(await client.forgetProject(runtimeId, created.placementId)).toBe("in-use")
    expect(await client.forgetProject(runtimeId, legacy)).toBe("unknown")
    const release = { type: "project.control", placementId: created.placementId, action: "request" } as const
    expect(decodeMachineRequest(release)).toEqual(release)
    const discover = { type: "project.releases" } as const
    const offer = { type: "project.offer", placementId: created.placementId } as const
    const consume = { type: "project.consume", ticket: crypto.randomUUID() } as const
    for (const request of [discover, offer, consume]) {
      expect(decodeMachineRequest(request)).toEqual(request)
      expect(() => decodeMachineRequest({ ...request, projectRoot })).toThrow()
      expect(() => decodeMachineRequest({ ...request, projectId: "other" })).toThrow()
    }
    expect(() => decodeMachineRequest({ ...release, projectRoot })).toThrow()
    const projectId = registry.list()[0]!.id
    using command = spyOn(projects, "release")
    const foreign = await ensureRemoteIdentity(userDataRoot, "dev")
    await expect(controlProject(machine, foreign.placementId(projectRoot), "request")).rejects.toThrow("no longer offers")
    await expect(controlProject(machine, legacy, "request")).rejects.toThrow("no longer offers")
    expect(await controlProject(machine, created.placementId, "request")).toBe("waiting")
    expect(await controlProject(machine, created.placementId, "request")).toBe("waiting")
    expect(await controlProject(machine, created.placementId, "cancel")).toBe("open")
    expect(command.mock.calls).toEqual([[projectId, "request"], [projectId, "request"], [projectId, "cancel"]])
    expect(await controlProject(machine, created.placementId, "stopTracking")).toBe("waiting")
    expect(command.mock.calls.at(-1)).toEqual([projectId, "stopTracking"])
    expect(await controlProject(machine, created.placementId, "status")).toBe("waiting")
    expect(await controlProject(machine, created.placementId, "status", "discover")).toBe("removing")
    const moved = join(home, "unavailable")
    renameSync(projectRoot, moved)
    try {
      expect(registry.list()).toEqual([])
      await expect(controlProject(machine, created.placementId, "status")).rejects.toThrow("no longer offers")
      expect(await controlProject(machine, created.placementId, "stopTracking")).toBe("waiting")
      expect(await controlProject(machine, created.placementId, "status", "confirm")).toBe("removing")
      expect(await controlProject(machine, created.placementId, "cancel", "confirm")).toBe("open")
    } finally {
      renameSync(moved, projectRoot)
    }
    expect(await controlProject(machine, created.placementId, "status", "confirm")).toBe("open")
    idle = true
    await expect(controlProject(machine, created.placementId, "request")).rejects.toThrow("release")
    refuseClose = false
    await waitFor(() => stub.placements(identity.runtimeId).some((item) => item.id === created.placementId && item.state === "dormant"))
    const failure = controlProject(machine, created.placementId, "status")
    await expect(failure).rejects.toBeInstanceOf(ProjectControlFailure)
    await expect(failure).rejects.toThrow("release")
    expect((await discoverReleasedProjects(machine)).released).toEqual([])
    expect(await controlProject(machine, created.placementId, "request")).toBe("released")
    expect(await controlProject(machine, created.placementId, "status")).toBe("released")
    await waitFor(() => stub.placements(identity.runtimeId).some((item) => item.id === created.placementId))
    await expect(attachDeviceChannel(stub.url, identity.runtimeId, created.placementId, device)).rejects.toMatchObject({ reason: "runtime_unavailable" })
    expect(projects.state(projectId)).toBeUndefined()
    const color = { type: "project.color", placementId: created.placementId, slot: 11 } as const
    expect(decodeMachineRequest(color)).toEqual(color)
    expect(() => decodeMachineRequest({ ...color, projectRoot })).toThrow()
    for (const slot of [-1, 1.5, 12]) expect(() => decodeMachineRequest({ ...color, slot })).toThrow()
    await expect(client.setProjectColor(runtimeId, foreign.placementId(projectRoot), 1)).rejects.toThrow("no longer offers")
    await client.setProjectColor(runtimeId, created.placementId, 11)
    expect(setProjectColor.mock.calls).toEqual([[projectId, 11]])
    setProjectColor.mockImplementationOnce(() => { throw new Error(projectRoot) })
    await expect(client.setProjectColor(runtimeId, created.placementId, 0)).rejects.toThrow(/^Could not save the project color\.$/)
    expect(new TextDecoder().decode(Buffer.concat(stub.pumped))).not.toContain("project.color")
    expect(await controlProject(machine, created.placementId, "request")).toBe("released")
    expect(opened).toEqual([projectRoot])
    {
      using _holder = spyOn(serving, "projectHolder").mockReturnValue("dev")
      using _open = spyOn(projects, "open").mockRejectedValueOnce(new serving.ProjectHeldError())
      const held = controlProject(machine, created.placementId, "open")
      await expect(held).rejects.toBeInstanceOf(ProjectControlFailure)
      await expect(held).rejects.toMatchObject({ reason: "held", message: expect.stringContaining(machineName("dev")) })
    }
    // Reading the list, including a row larger than a sealed frame, never opens a project.
    const stop = new AbortController()
    const chunks: Uint8Array[] = []
    const feed = client.connectAccountFeed(runtimeId, (chunk) => chunks.push(chunk), stop.signal)
    const expected = `${created.placementId}:${title}`
    await waitFor(() => Buffer.concat(chunks).length >= expected.length)
    expect(Buffer.concat(chunks).toString()).toBe(expected)
    expect(new TextDecoder().decode(Buffer.concat(stub.pumped))).not.toContain("private session")
    stop.abort()
    await feed
    await waitFor(() => feeds[0]?.aborted === true)
    await waitFor(() => lateWrite !== undefined)
    expect(lateWrite).toBe("ended")
    expect(opened).toEqual([projectRoot])
    using explicit = spyOn(projects, "open")
    expect(await controlProject(machine, created.placementId, "open")).toBe("open")
    expect(explicit.mock.calls).toEqual([[projectId, "explicit open"]])
    expect(new TextDecoder().decode(Buffer.concat(stub.pumped))).not.toContain("project.control")

    // A repository the machine refuses comes back as the machine's reason.
    expect(String(await requestProjectCreation({
      relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device, repository: "/home/person/secret",
      onOpening: () => {},
    }).catch((error: unknown) => error))).toContain("Name a repository as owner/repo")
    expect(git.calls).toHaveLength(1)

    // A revocation the relay has not heard yet: the store decides at the open.
    const calls = command.mock.calls.length
    const read = pairing.readRemotePairingStore
    const revoked = spyOn(pairing, "readRemotePairingStore").mockImplementation((root, lane) => ({ ...read(root, lane), devices: [] }))
    try {
      await expect(controlProject(machine, created.placementId, "request")).rejects.toThrow()
      await expect(client.forgetProject(runtimeId, created.placementId)).rejects.toThrow()
      await expect(client.setProjectColor(runtimeId, created.placementId, 3)).rejects.toThrow()
      expect(setProjectColor.mock.calls).toEqual([[projectId, 11], [projectId, 0]])
      expect(command).toHaveBeenCalledTimes(calls)
      expect(await requestProjectCreation({
        relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device, repository: "owner/other",
        onOpening: () => {},
      }).then(() => "resolved", () => "refused")).toBe("refused")
      // One that reaches the machine while the handshake or the request is on
      // the way: the open still finds the device, and the request does not.
      const refused = async (request: () => Promise<object | void>) => {
        let reads = 0
        revoked.mockImplementation((root, lane) => {
          const store = read(root, lane)
          return reads++ === 0 ? store : { ...store, devices: [] }
        })
        await expect(request()).rejects.toThrow()
        expect(reads).toBe(2)
      }
      const offersRead = callers.length
      await refused(() => requestProjectCreation({
        relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device, repository: "owner/other",
        onOpening: () => {},
      }))
      await refused(() => readProjectOffers(machine, signal))
      await refused(() => client.setProjectColor(runtimeId, created.placementId, 3))
      expect(callers).toHaveLength(offersRead)
      expect(setProjectColor).toHaveBeenCalledTimes(2)
    } finally { revoked.mockRestore() }
    expect(git.calls).toHaveLength(1)
    expect(opened).toEqual([projectRoot, projectRoot])
    let lostPairing = false
    const live = client.connectAccountFeed(runtimeId, () => {}, new AbortController().signal, () => { lostPairing = true })
    await waitFor(() => feeds.length === 2)
    await projects.close(projectId)
    await phone.setSelection({ runtimeId, placementId: created.placementId })
    expect(await client.forgetProject(runtimeId, created.placementId)).toBe("removed")
    await expect(client.setProjectColor(runtimeId, created.placementId, 2)).rejects.toThrow("no longer offers")
    expect(await controlProject(machine, created.placementId, "status", "confirm")).toBe("untracked")
    await expect(controlProject(machine, created.placementId, "status", "discover")).rejects.toThrow("no longer offers")
    await expect(controlProject(machine, created.placementId, "status")).rejects.toThrow("no longer offers")
    await expect(controlProject(machine, created.placementId, "open")).rejects.toThrow("no longer offers")
    expect(explicit).toHaveBeenCalledTimes(1)
    using saved = spyOn(phone, "setSelection")
    const reloaded = await createRelayClient(phone)
    try {
      expect(reloaded.snapshot().selected?.placementId).toBe(created.placementId)
      await waitFor(() => reloaded.snapshot().selected === undefined)
      await saved.mock.results[0]?.value
      expect(await phone.selection()).toBeUndefined()
    } finally {
      reloaded.close()
    }
    await pairing.mutateRemotePairingStore(userDataRoot, "installed", (store) => { store.devices = [] })
    await expect(live).rejects.toMatchObject({ reason: "device_not_paired" })
    expect(feeds[1]?.aborted).toBe(true)
    expect(lostPairing).toBe(true)
  } finally {
    client.close()
    refuseClose = false
    await service.dispose()
    await projectClone.dispose()
    await projects.dispose()
    await registry.dispose()
    stub.stop()
  }
})

test("a sealed offer opens exactly the released project once, only for the same device paired in both lanes", async () => {
  await using cleanup = new AsyncDisposableStack()
  const root = realpathSync(temporary("flywheel-relay-transfer-"))
  const userDataRoot = join(root, ".flywheel")
  const stub = startRelayStub()
  cleanup.defer(() => stub.stop())
  const phone = await makeDevice()
  const other = await makeDevice()
  const paired = (key: typeof phone, pairedAt = 1) => ({ id: key.id, label: "Phone", publicKey: toBase64Url(key.publicKey), pairedAt })
  const registry = createAccountProjectRegistry(accountAt(userDataRoot))
  cleanup.defer(() => registry.dispose())
  const record = (name: string) => {
    const projectRoot = join(root, name, "same")
    mkdirSync(projectRoot, { recursive: true })
    return registry.record({ projectRoot, label: "same" })
  }
  const project = record("one")
  const duplicate = record("two")
  const dev = createAccountProjectRegistry({ ...accountAt(userDataRoot), lane: "dev" })
  cleanup.defer(() => dev.dispose())
  dev.register(duplicate.id)
  const hold = async () => { throw new Error("inhibitor unavailable") }
  const machine = async (lane: "dev" | "installed") => {
    const identity = await ensureRemoteIdentity(userDataRoot, lane)
    await pairing.mutateRemotePairingStore(userDataRoot, lane, (store) => {
      store.relayUrl = stub.url
      store.devices = lane === "installed" ? [paired(phone)] : [paired(other), paired(phone)]
    })
    const local = lane === "installed" ? registry : dev
    const openProject = async () => ({ dispose: async () => {} })
    const projects = createAccountService({
      releases: local.projectReleases(lane), selectDirectories: local.directories, isAt: local.isAt,
      recordTrustedAttach: local.register, openProject,
    })
    cleanup.defer(() => projects.dispose())
    projects.openAdmission()
    const service = createAccountRelayService({
      userDataRoot, lane, version: "test", registry: local, projects, keepAwake: lane === "installed" ? NO_KEEP_AWAKE : { ...NO_KEEP_AWAKE, hold },
      projectClone: { clone: async () => { throw new Error("unexpected clone") } },
    })
    cleanup.defer(() => service.dispose())
    const address = (key = phone) => ({
      device: { ...key, deviceId: key.id }, relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey),
    })
    await waitFor(() => stub.placements(identity.runtimeId).some(({ id }) => id === identity.runtimeId))
    return { identity, address, projects, service }
  }
  const from = await machine("installed")
  const source = from.address()
  const id = from.identity.placementId(project.address.name)
  await waitFor(() => stub.placements(source.runtimeId).some((item) => item.id === id))
  await controlProject(source, id, "request")
  expect(await discoverReleasedProjects(source)).toEqual({ released: [id] })
  await expect(offerProject(source, id)).rejects.toBeInstanceOf(ProjectControlFailure)
  const to = await machine("dev")
  const destination = to.address()
  const target = to.identity.placementId(project.address.name)
  const offer = () => offerProject(source, id)
  const take = ({ ticket }: ProjectOffer) => consumeProjectOffer(destination, ticket)
  const refuses = (request: Promise<unknown>) => expect(request).rejects.toBeInstanceOf(ProjectControlFailure)
  await refuses(controlProject(destination, target, "open"))
  const peer = { lane: "dev", runtimeId: destination.runtimeId } as const
  // The service also reads the registry after each write of a pairing store. That work ends first, so only the discovery counts.
  await from.service.prepareProject(projectAt("/scratch/no-such-project"))
  {
    using list = spyOn(registry, "list")
    using read = spyOn(registry, "read")
    using reload = spyOn(registry, "reload")
    expect(await discoverReleasedProjects(source)).toEqual({ released: [id], destination: { ...peer, eligible: [id] } })
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  }
  await refuses(offerProject(source, target))
  const first = await offer()
  expect(first).toEqual({ ...peer, ticket: expect.any(String) })
  await refuses(consumeProjectOffer(to.address(other), first.ticket))
  await refuses(consumeProjectOffer(source, first.ticket))
  {
    const later = Date.now() + 31_000
    using _clock = spyOn(Date, "now").mockReturnValue(later)
    await refuses(take(first))
  }
  for (const lane of ["dev", "installed"] as const) {
    const pending = await offer()
    await pairing.mutateRemotePairingStore(userDataRoot, lane, (store) => {
      store.devices = store.devices.map((device) => device.id === phone.id ? paired(phone, 2) : device)
    })
    await refuses(take(pending))
  }
  const old = await offer()
  await controlProject(source, id, "open")
  await refuses(offer())
  expect((await discoverReleasedProjects(source)).released).toEqual([])
  await controlProject(source, id, "request")
  await waitFor(() => stub.placements(source.runtimeId).some((item) => item.id === id))
  await refuses(take(old))
  const hidden = await offer()
  registry.forget(project.id)
  await refuses(take(hidden))
  expect((await discoverReleasedProjects(source)).released).toEqual([])
  registry.register(project.id)
  await waitFor(() => stub.placements(source.runtimeId).some((item) => item.id === id))
  const listed = await offer()
  dev.register(project.id)
  const stale = take(listed)
  await refuses(stale)
  await expect(stale).rejects.toThrow("in Dev")
  const unavailable = offer()
  await refuses(unavailable)
  await expect(unavailable).rejects.toThrow("in Dev")
  expect((await discoverReleasedProjects(source)).destination?.eligible).toEqual([])
  {
    // Forget during discovery, before the Installed registry can receive the file change.
    const releases = registry.readProjectReleases
    using _forget = spyOn(registry, "readProjectReleases").mockImplementationOnce((lane) => {
      dev.forget(project.id)
      return releases(lane)
    })
    expect((await discoverReleasedProjects(source)).destination?.eligible).toEqual([id])
  }
  using explicit = spyOn(to.projects, "open").mockRejectedValueOnce(new Error("start failed"))
  const failed = await offer()
  await refuses(take(failed))
  await refuses(take(failed))
  expect(dev.read(project.id)).toBeUndefined()
  const superseded = await offer()
  const current = await offer()
  await refuses(take(superseded))
  const results = await Promise.allSettled([take(current), take(current)])
  expect(results.filter((result) => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: target }])
  await refuses(take(current))
  expect(explicit.mock.calls).toEqual([[project.id, "explicit open"], [project.id, "explicit open"]])
  expect(dev.read(project.id)?.projectRoot).toBe(project.projectRoot)
  expect(await controlProject(source, id, "status")).toBe("released")
  expect(await controlProject(destination, target, "stopTracking")).toBe("untracked")
  await refuses(controlProject(destination, target, "open"))
  expect(dev.read(project.id)).toBeUndefined()
  expect(await controlProject(source, id, "status")).toBe("released")
  const pumped = Buffer.concat(stub.pumped)
  for (const secret of ["project.releases", "project.offer", "project.consume", "stopTracking", current.ticket, project.projectRoot]) expect(pumped.indexOf(secret)).toBe(-1)
})
