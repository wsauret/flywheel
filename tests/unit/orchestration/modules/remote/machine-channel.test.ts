import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createAccountRelayService } from "../../../../../src/orchestration/modules/remote/account-relay-service.js"
import { NO_KEEP_AWAKE } from "../../../../../src/orchestration/modules/remote/keep-awake.js"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service.js"
import * as serving from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import * as pairing from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import { createAccountProjectClone } from "../../../../../src/orchestration/app-service/account/project-management/account-project-clone.js"
import { ensureRemoteIdentity } from "../../../../../src/orchestration/modules/remote/pairing/remote-identity.js"
import { ProjectControlFailure, controlProject, decodeMachineRequest, requestProjectCreation, resolveLegacyPlacement, type CreatedProject } from "../../../../../src/protocol/modules/remote/project-creation.js"
import { attachDeviceChannel } from "../../../../../src/protocol/modules/remote/relay-channel.js"
import { toBase64Url } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { startRelayStub } from "./relay-stub.js"
import { machineName } from "../../../../../src/orchestration/modules/remote/pairing/remote-pairing-exchange.js"
import { createProjectStates } from "../../../../../src/orchestration/app-service/account/known/project-states.js"
import { openTerminalDeviceStore } from "../../../../../src/orchestration/modules/remote/terminal/terminal-device-store.js"
import { createRelayClient } from "../../../../../src/protocol/modules/remote/relay-client.js"
import { deviceIdentity } from "../../../../../src/protocol/modules/remote/relay-device.js"
import { waitFor } from "./_remote-device-fixtures.js"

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
  const webSessions: NonNullable<Parameters<typeof createAccountRelayService>[0]["webSessions"]> = {
    forget: known.forget,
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
  const service = createAccountRelayService({ webSessions, userDataRoot, lane: "installed", version: "test", registry, projects, projectClone, keepAwake: NO_KEEP_AWAKE })
  try {
    // A machine with no project yet still offers to create one, under the machine's name.
    await waitFor(() => stub.placements(identity.runtimeId).some((placement) => placement.id === identity.runtimeId))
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

    expect(() => decodeMachineRequest({ type: "account.feed", projectRoot })).toThrow()
    expect(() => decodeMachineRequest({ type: "project.forget", placementId: created.placementId, projectRoot })).toThrow()
    expect(await client.forgetProject(runtimeId, created.placementId)).toBe("in-use")
    expect(await client.forgetProject(runtimeId, legacy)).toBe("unknown")
    const release = { type: "project.control", placementId: created.placementId, action: "request" } as const
    expect(decodeMachineRequest(release)).toEqual(release)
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
    idle = true
    await expect(controlProject(machine, created.placementId, "request")).rejects.toThrow("release")
    refuseClose = false
    await waitFor(() => stub.placements(identity.runtimeId).some((item) => item.id === created.placementId && item.state === "dormant"))
    const failure = controlProject(machine, created.placementId, "status")
    await expect(failure).rejects.toBeInstanceOf(ProjectControlFailure)
    await expect(failure).rejects.toThrow("release")
    expect(await controlProject(machine, created.placementId, "request")).toBe("released")
    expect(await controlProject(machine, created.placementId, "status")).toBe("released")
    await waitFor(() => stub.placements(identity.runtimeId).some((item) => item.id === created.placementId))
    await expect(attachDeviceChannel(stub.url, identity.runtimeId, created.placementId, device)).rejects.toMatchObject({ reason: "runtime_unavailable" })
    expect(projects.state(projectId)).toBeUndefined()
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
      expect(command).toHaveBeenCalledTimes(calls)
      expect(await requestProjectCreation({
        relay: stub.url, runtimeId: identity.runtimeId, runtimePublicKey: toBase64Url(identity.publicKey), device, repository: "owner/other",
        onOpening: () => {},
      }).then(() => "resolved", () => "refused")).toBe("refused")
    } finally { revoked.mockRestore() }
    expect(git.calls).toHaveLength(1)
    expect(opened).toEqual([projectRoot, projectRoot])
    let lostPairing = false
    const live = client.connectAccountFeed(runtimeId, () => {}, new AbortController().signal, () => { lostPairing = true })
    await waitFor(() => feeds.length === 2)
    await projects.close(projectId)
    expect(await client.forgetProject(runtimeId, created.placementId)).toBe("removed")
    await expect(controlProject(machine, created.placementId, "open")).rejects.toThrow("no longer offers")
    expect(explicit).toHaveBeenCalledTimes(1)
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
