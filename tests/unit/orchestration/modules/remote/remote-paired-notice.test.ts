import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mutateRemotePairingStore, type PairedDevice } from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import type { NotificationEpisodeInput } from "../../../../../src/infra/substrate/events/notification-episode.js"
import { createRemoteAccess, type RemoteAccess } from "../../../../../src/orchestration/modules/remote/remote-access.js"
import { PendingRelaySocket, startRelayStub, type RelayStub } from "./relay-stub.js"
import { pairDevice, pairedNotices, viewWhere } from "./_remote-device-fixtures.js"
import { accountAt } from "../../../../helpers/directories.js"
import { closedProjectStates } from "../../../../helpers/module-kernel.js"

/** A device that reaches the account's pairing store raises one "Remote
 *  device paired" warning in every project that is open at that moment. */
describe("the paired-device notice", () => {
  let stub: RelayStub
  let userDataRoot: string
  let projectRoot: string
  const notifications: NotificationEpisodeInput[] = []
  const remotes: RemoteAccess[] = []
  const registries: ReturnType<typeof createAccountProjectRegistry>[] = []

  const createRemote = ({ at = projectRoot, ...overrides }: Partial<Omit<Parameters<typeof createRemoteAccess>[0], "project">> & { readonly at?: string } = {}) => {
    const projectRegistry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(projectRegistry)
    projectRegistry.register(projectRegistry.open(at).id)
    const remote = createRemoteAccess({
      projectRegistry, projectStates: closedProjectStates(projectRegistry), userDataRoot, lane: "installed", accountHome: "/account", project: projectRegistry.open(at), version: "test",
      publish: () => {}, notify: (operation) => { notifications.push(operation) },
      relayUrl: stub.url, appOrigin: "https://remote.example.test",
      ...overrides,
    })
    remotes.push(remote)
    return remote
  }

  beforeEach(() => {
    stub = startRelayStub()
    userDataRoot = mkdtempSync(join(tmpdir(), "flywheel-remote-user-"))
    projectRoot = mkdtempSync(join(tmpdir(), "flywheel-remote-project-"))
    notifications.length = 0
  })

  afterEach(async () => {
    for (const remote of remotes.splice(0)) await remote.dispose()
    for (const registry of registries.splice(0)) await registry.dispose()
    stub.stop()
    rmSync(userDataRoot, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  })

  const phone = (id: string): PairedDevice => ({ id, label: `Phone ${id}`, publicKey: "AAAA", pairedAt: 1 })
  /** Writes a device as the account's relay service does when `flywheel
   *  remote pair` or the terminal remote pairs one: through the store, with
   *  no call into any project's remote access. */
  const writeDevice = (device: PairedDevice) => mutateRemotePairingStore(userDataRoot, "installed", (store) => {
    store.devices = [...store.devices, device]
  })
  /** Waits until `remote` has read the store once: any entry point that
   *  needs the devices loads it first, and forgetting no project changes nothing. */
  const loaded = (remote: RemoteAccess) => remote.forgetProject("none")
  /** Renames `deviceId` in the store and waits until `remote` shows it. Every
   *  reload raises its notices when it reads, so once a read of this write is
   *  shown, no earlier write can still raise one. */
  async function settled(remote: RemoteAccess, deviceId: string): Promise<void> {
    const label = `settled ${crypto.randomUUID()}`
    await mutateRemotePairingStore(userDataRoot, "installed", (store) => {
      store.devices = store.devices.map((device) => device.id === deviceId ? { ...device, label } : device)
    })
    await viewWhere(remote, (view) => view.devices.some((device) => device.label === label))
  }

  test("a pairing through the project's own window raises exactly one", async () => {
    const remote = createRemote()
    const { device } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1)
    await settled(remote, device.id)
    expect(pairedNotices(notifications).map((notice) => notice.sourceId)).toEqual([`remote.paired.${device.id}`])
  })

  test("with two open projects, one pairing raises one warning in each project's list", async () => {
    const otherProject = join(projectRoot, "other")
    mkdirSync(otherProject)
    const lists: NotificationEpisodeInput[][] = [[], []]
    const placements = lists.map((list, index) => createRemote({
      at: index === 0 ? projectRoot : otherProject,
      connectWebSocket: () => new PendingRelaySocket(),
      notify: (operation) => { list.push(operation) },
    }))
    for (const placement of placements) await loaded(placement)
    await writeDevice(phone("phone-a"))
    const warning = { sourceId: "remote.paired.phone-a", title: "Remote device paired", message: `Phone phone-a can now open this account's projects through ${stub.url}.`, severity: "warning", action: { kind: "open-surface", surface: "remote", name: "Remote access" } } as const
    for (const placement of placements) await viewWhere(placement, (view) => view.devices.length === 1)
    for (const placement of placements) await settled(placement, "phone-a")
    expect(lists.map(pairedNotices)).toEqual([[warning], [warning]])
  })

  test("reopening a project raises no warning for devices paired while it was closed", async () => {
    const closed = createRemote({ connectWebSocket: () => new PendingRelaySocket() })
    await loaded(closed)
    await closed.dispose()
    await writeDevice(phone("phone-a"))
    await writeDevice(phone("phone-b"))
    const remote = createRemote({ connectWebSocket: () => new PendingRelaySocket() })
    await viewWhere(remote, (view) => view.devices.length === 2)
    await settled(remote, "phone-a")
    expect(pairedNotices(notifications)).toEqual([])
  })
})
