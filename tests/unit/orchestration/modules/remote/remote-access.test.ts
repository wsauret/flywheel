import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Deferred, Effect, Redacted, Stream } from "effect"
import { Socket } from "effect/socket"

import * as pairingStore from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import { mutateRemotePairingStore, readRemotePairingStore, type PairedDevice } from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import { ensureRemoteIdentity, remoteIdentityFrom } from "../../../../../src/orchestration/modules/remote/pairing/remote-identity.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import type { NotificationEpisodeInput } from "../../../../../src/infra/substrate/events/notification-episode.js"
import { createRemoteAccess, type RemoteAccess, type RemoteAccessOptions } from "../../../../../src/orchestration/modules/remote/remote-access.js"
import { attachDeviceChannel, RELAY_HEARTBEAT } from "../../../../../src/protocol/modules/remote/relay-channel.js"
import {
  asKeyPair,
  DEFAULT_RELAY_URL,
  DEV_RELAY_URL,
  fromBase64Url,
  parsePairingCodeUrl,
  statedSilenceDeadlineMs,
  toBase64Url,
} from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { FailedRelaySocket, PendingRelaySocket, startRelayStub, type RelayStub } from "./relay-stub.js"
import { manualHeartbeatClock } from "../../../../helpers/heartbeat-clock.js"
import { deviceIdentity, fromText, openPairing, pairDevice, pairedNotices, sealDevice, text, viewWhere, waitFor } from "./_remote-device-fixtures.js"
import { accountAt } from "../../../../helpers/directories.js"
import { closedProjectStates } from "../../../../helpers/module-kernel.js"
import { createProjectStates } from "../../../../../src/orchestration/app-service/account/known/project-states.js"
import type { ProjectId } from "../../../../../src/infra/projects/project-records.js"

/** The runtime's remote-access service against an in-process relay that speaks
 *  the contract: pairing, attaching, revocation, reconnect, and the one thing
 *  the whole design rests on, that the relay pumps frames it cannot read. */

describe("remote access against a relay", () => {
  let stub: RelayStub
  let userDataRoot: string
  let projectRoot: string
  const published: RuntimeUiPatchInput[] = []
  const notifications: NotificationEpisodeInput[] = []
  const remotes: RemoteAccess[] = []
  const registries: ReturnType<typeof createAccountProjectRegistry>[] = []

  /** The placement of the project at `at`, over a registry of its own unless a test lends one. */
  const createRemote = ({ projectRegistry: borrowedRegistry, at = projectRoot, ...overrides }: Partial<Omit<RemoteAccessOptions, "project" | "projectRegistry">> & { readonly projectRegistry?: ReturnType<typeof createAccountProjectRegistry>; readonly at?: string } = {}) => {
    let projectRegistry = borrowedRegistry
    if (projectRegistry === undefined) {
      const ownedRegistry = createAccountProjectRegistry({ ...accountAt(userDataRoot), lane: overrides.lane ?? "installed" })
      ownedRegistry.register(ownedRegistry.open(at).id)
      registries.push(ownedRegistry)
      projectRegistry = ownedRegistry
    }
    const remote = createRemoteAccess({
      projectRegistry,
      projectStates: closedProjectStates(projectRegistry),
      userDataRoot,
      lane: "installed",
      accountHome: "/account",
      project: projectRegistry.open(at),
      version: "test",
      publish: (input) => { published.push(input) },
      notify: (operation) => { notifications.push(operation) },
      relayUrl: stub.url,
      appOrigin: "https://remote.example.test",
      ...overrides,
    })
    remotes.push(remote)
    return remote
  }
  const placementId = async (root: string) => (await remoteIdentityFrom(readRemotePairingStore(userDataRoot, "installed"))).placementId(root)

  beforeEach(() => {
    stub = startRelayStub()
    userDataRoot = mkdtempSync(join(tmpdir(), "flywheel-remote-user-"))
    projectRoot = mkdtempSync(join(tmpdir(), "flywheel-remote-project-"))
    published.length = 0
    notifications.length = 0
  })

  afterEach(async () => {
    for (const remote of remotes.splice(0)) await remote.dispose()
    for (const registry of registries.splice(0)) await registry.dispose()
    stub.stop()
    rmSync(userDataRoot, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  })

  test("says that a phone cannot open an asleep project, with the cause, while the account's relay service could not start, and publishes its recovery", async () => {
    let fault: string | undefined = "EACCES: permission denied, mkdir '/account/.flywheel/auth'"
    const listeners = new Set<() => void>()
    const remote = createRemote({
      accountModules: {
        service: () => undefined,
        fault: (moduleId) => moduleId === "remote" ? fault : undefined,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    })
    expect(remote.view().lastError).toBe(`A phone cannot open an asleep project: ${fault}`)

    fault = undefined
    for (const listener of listeners) listener()
    await viewWhere(remote, (view) => view.lastError === null)
    expect(published.at(-1)?.payload).toMatchObject({ kind: "remote.changed", remote: { lastError: null } })
    await remote.dispose()
    expect(listeners.size).toBe(0)
  })

  test("states a pairing store it cannot read when it has no relay of its own, and still starts", () => {
    mkdirSync(join(userDataRoot, "auth"), { recursive: true })
    writeFileSync(join(userDataRoot, "auth", "remote.json"), "{ not json")
    const remote = createRemote({ relayUrl: undefined })
    expect(remote.view().lastError).toContain("is not valid JSON")
  })

  test("a pairing window that ends with no paired device ends the relay connection", async () => {
    // An identity that already exists, so no store reload follows the open
    // and stands in for the window's own end.
    await ensureRemoteIdentity(userDataRoot, "installed")
    const remote = createRemote()
    await remote.openPairing()
    await viewWhere(remote, (view) => view.connection === "connected")
    await remote.cancelPairing()
    await viewWhere(remote, (view) => view.connection === "off", 1_000)
    await waitFor(() => stub.runtimes.size === 0)
  })

  test.each(["installed", "dev"] as const)("pairs a device in %s through the sealed pairing channel and keeps its subscription when paired again", async (lane) => {
    const remote = createRemote({ lane })
    const label = "Private phone label for encrypted pairing regression"
    const { device, result, runtimeId, code } = await pairDevice(stub.url, remote, label)
    // The code and the answer name the machine by its host name, not by a project's.
    const host = hostname().replace(/\.local$/, "")
    const machine = lane === "dev" ? `dev (${host})` : host
    expect(code.label).toBe(machine)
    expect(result).toEqual({ type: "pair.accepted", runtimeLabel: machine })
    const view = await viewWhere(remote, (current) => current.devices.length === 1 && current.pairing === null)
    expect(view.devices[0]!.id).toBe(device.id)
    expect(view.devices[0]!.label).toBe(label)
    expect(readRemotePairingStore(userDataRoot, lane).devices[0]!.publicKey).toBe(toBase64Url(device.publicKey))
    if (lane === "dev") expect(readRemotePairingStore(userDataRoot, "installed").devices).toEqual([])
    // The relay's allowlist learned the device without a reconnect.
    await waitFor(() => stub.runtimes.get(runtimeId)?.data.devices?.has(device.id) === true)
    await waitFor(() => stub.pairingWindows.size === 0)
    // The relay saw the request only sealed.
    const wire = stub.pumped.map((frame) => new TextDecoder("utf-8", { fatal: false }).decode(frame)).join("")
    expect(wire).not.toContain("pair.request")
    expect(wire).not.toContain(label)
    await waitFor(() => pairedNotices(notifications).length === 1)
    expect(published.some((input) => input.payload.kind === "remote.changed")).toBe(true)
    const subscription = { endpoint: "https://push.test/phone", expirationTime: null, keys: { p256dh: "key", auth: "auth" } }
    await remote.setPushSubscription(device.id, subscription)
    expect(remote.view().devices[0]?.notifies).toBe(true)
    await pairDevice(stub.url, remote, "Renamed phone", device)
    await viewWhere(remote, (current) => current.pairing === null && current.devices[0]?.label === "Renamed phone")
    expect(remote.pushTargets().map((entry) => entry.subscription)).toEqual([subscription])
    const address = await remote.notificationAddress()
    expect(address.machine).toBe(machine)
    expect(address.project).toBe(basename(projectRoot))
    expect(address.machine).not.toBe(address.project)
    // The relay the runtime is attached to and the one the device paired through are the same.
    expect(address.relay).toBe(stub.url)
    expect(code.relay).toBe(address.relay)
    const gone = Promise.withResolvers<void>()
    const removal = gone.promise.then(() => remote.forgetPushSubscription(device.id, subscription))
    const replacement = { ...subscription, endpoint: "https://push.test/replacement" }
    await remote.setPushSubscription(device.id, replacement)
    gone.resolve()
    await removal
    expect(remote.pushTargets().map((entry) => entry.subscription)).toEqual([replacement])
    const rotated = { ...replacement, keys: { p256dh: "new-key", auth: "new-auth" } }
    await remote.setPushSubscription(device.id, rotated)
    await remote.forgetPushSubscription(device.id, replacement)
    expect(remote.pushTargets().map((entry) => entry.subscription)).toEqual([rotated])
    await remote.forgetPushSubscription(device.id, rotated)
    expect(remote.pushTargets()).toEqual([])
    expect(remote.view().devices[0]?.notifies).toBe(false)
  })

  test("a paired device attaches, exchanges sealed bytes with the accepted socket, and counts as attached", async () => {
    const remote = createRemote()
    const { device, runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1)
    // The relay sees a digest keyed by this runtime's identity, never one that a guessed path confirms.
    const announced = stub.placements(runtimeId).map((placement) => placement.id)
    expect(announced).toEqual([await placementId(projectRoot)])
    expect(announced).not.toContain(createHash("sha256").update(projectRoot).digest("base64url"))
    const echoed = Deferred.makeUnsafe<string>()
    remote.acceptChannels(async (socket: Socket.Socket, paired: PairedDevice) => {
      expect(paired.id).toBe(device.id)
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const { write } = yield* socket.writer
        yield* Stream.runForEach(Socket.toStream(socket), (bytes) => Effect.andThen(Effect.sync(() => Deferred.doneUnsafe(echoed, Effect.succeed(fromText(bytes)))), write(text(`echo:${fromText(bytes)}`))))
      })).pipe(Effect.exit))
    })
    const runtimePublicKey = fromBase64Url(readRemotePairingStore(userDataRoot, "installed").identity!.publicKey)
    const ws = await attachDeviceChannel(stub.url, runtimeId, await placementId(projectRoot), { ...device, deviceId: device.id })
    const channel = await sealDevice(ws, device, { kind: "paired", publicKey: runtimePublicKey })
    await Effect.runPromise(channel.write(text("the secret message")))
    await waitFor(() => channel.received.length === 1)
    expect(fromText(channel.received[0]!)).toBe("echo:the secret message")
    expect(await Effect.runPromise(Deferred.await(echoed))).toBe("the secret message")
    const attached = await viewWhere(remote, (view) => view.attachedClients === 1)
    expect(attached.devices.map((paired) => paired.attached)).toEqual([true])
    // The attached count is the reading; an attachment raises no notification,
    // because the device reading it would be the one attached.
    expect(notifications.some((operation) => operation.type === "raise" && /connected|attached/i.test(operation.occurrence.title))).toBe(false)
    const wire = stub.pumped.map((frame) => new TextDecoder("utf-8", { fatal: false }).decode(frame)).join("")
    expect(wire).not.toContain("secret message")
    // The relay holds the machine's side of each channel, the pairing channel
    // and this one, to the heartbeat it keeps, which is how a device learns of
    // a machine whose link died.
    expect(stub.channelUrls.map((url) => statedSilenceDeadlineMs(new URL(url)))).toEqual([RELAY_HEARTBEAT.deadlineMs, RELAY_HEARTBEAT.deadlineMs])
    // The control socket states its heartbeat too, so a control socket that
    // died with the machine's link leaves presence within the same deadline.
    expect(stub.controlUrls.length).toBeGreaterThan(0)
    expect(stub.controlUrls.map((url) => statedSilenceDeadlineMs(new URL(url)))).toEqual(stub.controlUrls.map(() => RELAY_HEARTBEAT.deadlineMs))
    await channel.close()
    const detached = await viewWhere(remote, (view) => view.attachedClients === 0)
    expect(detached.devices.map((paired) => paired.attached)).toEqual([false])
    expect(notifications.some((operation) => operation.type === "resolve" && operation.sourceId === "remote.attached")).toBe(false)
    // The relay closed the machine's side itself, so there is nothing to report.
    expect(stub.endedChannels).toEqual([])
  })

  test("tells the relay at once when its side of a device channel ends with no close the relay saw, and the device hears it", async () => {
    // The edge can drop the machine's channel socket while the relay object
    // hears nothing and keeps pumping the device's frames into it. Only the
    // machine sees that end at once, so it reports it on its control socket.
    const remote = createRemote()
    const { device, runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1)
    remote.acceptChannels(async (socket: Socket.Socket) => {
      await Effect.runPromise(Stream.runDrain(Socket.toStream(socket)).pipe(Effect.exit))
    })
    const runtimePublicKey = fromBase64Url(readRemotePairingStore(userDataRoot, "installed").identity!.publicKey)
    const ws = await attachDeviceChannel(stub.url, runtimeId, await placementId(projectRoot), { ...device, deviceId: device.id })
    const channel = await sealDevice(ws, device, { kind: "paired", publicKey: runtimePublicKey })
    await Effect.runPromise(channel.established)
    await viewWhere(remote, (view) => view.attachedClients === 1)
    const severedAt = Date.now()
    stub.severChannel()
    const deviceClose = await ws.streams.closed
    expect(Date.now() - severedAt).toBeLessThan(1_000)
    expect(deviceClose).toMatchObject({ code: 1000, reason: "peer closed 1006: the machine's side ended" })
    expect(stub.endedChannels).toHaveLength(1)
    await viewWhere(remote, (view) => view.attachedClients === 0)
    await channel.close()
  })

  test("closes a device channel whose link to the relay stops answering, so it no longer counts as attached", async () => {
    const heartbeat = manualHeartbeatClock()
    const remote = createRemote({ random: () => 0, heartbeat: { intervalMs: 5, deadlineMs: 20, clock: heartbeat.clock } })
    const { device, runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1)
    remote.acceptChannels(async (socket: Socket.Socket) => {
      await Effect.runPromise(Stream.runDrain(Socket.toStream(socket)).pipe(Effect.exit))
    })
    const runtimePublicKey = fromBase64Url(readRemotePairingStore(userDataRoot, "installed").identity!.publicKey)
    const ws = await attachDeviceChannel(stub.url, runtimeId, await placementId(projectRoot), { ...device, deviceId: device.id })
    const channel = await sealDevice(ws, device, { kind: "paired", publicKey: runtimePublicKey })
    await Effect.runPromise(channel.established)
    await viewWhere(remote, (view) => view.attachedClients === 1)
    // The link goes half-open: pings get no answer, and no close ever arrives.
    // The phone is quiet, as a phone reading a transcript is.
    // The deadline runs from the first ping that goes unanswered, one
    // interval in.
    stub.answerPings = false
    heartbeat.advance(20)
    expect(remote.view().attachedClients).toBe(1)
    heartbeat.advance(5)
    const detached = await viewWhere(remote, (view) => view.attachedClients === 0)
    expect(detached.devices.map((paired) => paired.attached)).toEqual([false])
    await channel.close()
  })

  test("a revoked device is refused by the relay", async () => {
    const remote = createRemote()
    const { device, runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1)
    expect(await remote.revokeDevice(device.id)).toBe(true)
    expect(await remote.revokeDevice(device.id)).toBe(false)
    expect(readRemotePairingStore(userDataRoot, "installed").devices).toEqual([])
    await waitFor(() => stub.runtimes.get(runtimeId) === undefined || stub.runtimes.get(runtimeId)!.data.devices!.size === 0)
    expect(await attachDeviceChannel(stub.url, runtimeId, "x".repeat(43), { ...device, deviceId: device.id }).catch((error: unknown) => error)).toHaveProperty("reason", expect.stringMatching(/^(device_not_paired|runtime_offline|closed)$/))
  })

  test("reconnects to the relay after it drops the control channel", async () => {
    const remote = createRemote({ random: () => 0 })
    const { runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1 && view.connection === "connected")
    stub.dropRuntime(runtimeId)
    await viewWhere(remote, (view) => view.connection === "reconnecting")
    const view = await viewWhere(remote, (current) => current.connection === "connected")
    expect(view.lastError).toBeNull()
    expect(stub.runtimes.has(runtimeId)).toBe(true)
  })

  test.each([["installed", DEFAULT_RELAY_URL], ["dev", DEV_RELAY_URL]] as const)("the %s lane, naming no relay, pairs through %s", async (lane, relay) => {
    const dials: string[] = []
    const remote = createRemote({ lane, relayUrl: undefined, connectWebSocket: (url) => { dials.push(url); return new PendingRelaySocket() } })
    const window = await remote.openPairing()
    expect(parsePairingCodeUrl(window.code).relay).toBe(relay)
    await waitFor(() => dials.length > 0)
    expect(dials.every((url) => url.startsWith(`${relay}/`))).toBe(true)
    expect(remote.view().relayUrl).toBe(relay)
  })

  describe("a pairing that another placement writes while the store is read", () => {
    const OWN_RELAY = "ws://own-relay.invalid"
    const pairOwnRelay = () => mutateRemotePairingStore(userDataRoot, "installed", (store) => {
      store.relayUrl = OWN_RELAY
      store.devices = [{ id: "phone", label: "Phone", publicKey: "AAAA", pairedAt: 1 }]
    })
    const dialedHosts = (dials: string[]) => [...new Set(dials.map((url) => new URL(url).host))]

    test("notices a write that lands while the first load of the store is under way", async () => {
      await ensureRemoteIdentity(userDataRoot, "installed")
      // The first load reads the store and then imports the identity key; the
      // write lands while that import waits, after the read.
      const importKey = crypto.subtle.importKey.bind(crypto.subtle)
      const paused = Promise.withResolvers<void>()
      const firstImport = Promise.withResolvers<void>()
      const spy = spyOn(crypto.subtle, "importKey").mockImplementationOnce(async (format, keyData, ...rest) => {
        paused.resolve()
        await firstImport.promise
        if (format === "jwk" || !ArrayBuffer.isView(keyData)) throw new Error("the identity key imports as pkcs8 bytes")
        return importKey(format, keyData, ...rest)
      })
      try {
        const dials: string[] = []
        const remote = createRemote({ relayUrl: undefined, connectWebSocket: (url) => { dials.push(url); return new PendingRelaySocket() } })
        await paused.promise
        await pairOwnRelay()
        await viewWhere(remote, (view) => view.devices.length === 1 && view.relayUrl === OWN_RELAY)
        await waitFor(() => dials.length > 0)
        firstImport.resolve()
        expect(dialedHosts(dials)).toEqual(["own-relay.invalid"])
      } finally {
        firstImport.resolve()
        spy.mockRestore()
      }
    })
  })

  test("retries an unreachable relay without raising a notification", async () => {
    let attempts = 0
    const remote = createRemote({
      random: () => 0,
      connectWebSocket: (url) => attempts++ === 0 ? new FailedRelaySocket() : new WebSocket(url),
    })
    await remote.openPairing()
    const view = await viewWhere(remote, (current) => current.connection === "connected" && current.lastError === null)
    expect(view.lastError).toBeNull()
    expect(attempts).toBe(2)
    expect(notifications.some((operation) => operation.type === "raise" && operation.occurrence.title === "Remote relay unreachable")).toBe(false)
  })

  test("a second placement shares the first's devices and loses the channel when the first revokes one", async () => {
    const first = createRemote()
    const { device, runtimeId } = await pairDevice(stub.url, first)
    const otherProject = mkdtempSync(join(tmpdir(), "flywheel-remote-project2-"))
    try {
      const second = createRemote({ at: otherProject })
      const connected = await viewWhere(second, (view) => view.connection === "connected" && view.devices.length === 1)
      expect(connected.devices.map((paired) => paired.id)).toEqual([device.id])
      second.acceptChannels((socket) => Effect.runPromise(Stream.runDrain(Socket.toStream(socket)).pipe(Effect.ignore)))
      const runtimePublicKey = fromBase64Url(readRemotePairingStore(userDataRoot, "installed").identity!.publicKey)
      const ws = await attachDeviceChannel(stub.url, runtimeId, await placementId(otherProject), { ...device, deviceId: device.id })
      const channel = await sealDevice(ws, device, { kind: "paired", publicKey: runtimePublicKey })
      await viewWhere(second, (view) => view.attachedClients === 1)
      expect(await first.revokeDevice(device.id)).toBe(true)
      const revoked = await viewWhere(second, (view) => view.devices.length === 0 && view.attachedClients === 0, 1_000)
      expect(revoked.devices).toEqual([])
      await channel.close()
    } finally {
      rmSync(otherProject, { recursive: true, force: true })
    }
  })

  test("both lanes share push registration, renewal, removal, and live key changes", async () => {
    const installed = createRemote()
    const dev = createRemote({ lane: "dev" })
    const { device } = await pairDevice(stub.url, dev)
    const subscription = { endpoint: "https://push.test/shared-phone", expirationTime: null, keys: { p256dh: "key", auth: "auth" } }
    await dev.setPushSubscription(device.id, subscription)
    await pairDevice(stub.url, installed, "same phone", device)
    expect(installed.pushTargets()[0]?.subscription).toEqual(subscription)
    await viewWhere(installed, (view) => view.devices[0]?.notifies === true)
    expect(installed.pushTargets()[0]?.subscription).toEqual(subscription)
    expect(dev.view().devices[0]?.notifies).toBe(true)
    expect(await dev.renameDevice(device.id, "renamed phone")).toBe(true)
    expect(readRemotePairingStore(userDataRoot, "dev").devices[0]?.label).toBe("renamed phone")
    expect(await dev.renameDevice("not-a-device", "x")).toBe(false)
    expect(dev.pushTargets()[0]?.subscription).toEqual(subscription)
    expect(dev.view().devices[0]?.label).toBe("renamed phone")
    await pairDevice(stub.url, dev, "paired again", device)
    await viewWhere(dev, (view) => view.pairing === null && view.devices[0]?.label === "paired again")
    expect(dev.pushTargets()[0]?.subscription).toEqual(subscription)
    expect(dev.view().machine).toBe(`dev (${installed.view().machine})`)
    const original = installed.view().pushPublicKey
    if (original === null) throw new Error("the installed lane published no push key")
    expect(dev.view().pushPublicKey).toBe(original)
    expect(dev.pushTargets()[0]?.vapid.publicKey).toBe(original)
    expect(installed.pushTargets()[0]?.vapid.publicKey).toBe(original)
    const pair = asKeyPair(await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]))
    const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))
    const privateKey = Redacted.make(toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))))
    await mutateRemotePairingStore(userDataRoot, "installed", (store) => {
      store.vapid = { publicKey, privateKey }
    })
    await Promise.all([viewWhere(installed, (view) => view.pushPublicKey === publicKey), viewWhere(dev, (view) => view.pushPublicKey === publicKey)])
    expect(dev.pushTargets()[0]?.vapid.publicKey).toBe(publicKey)
    expect(installed.pushTargets()[0]?.vapid.publicKey).toBe(publicKey)
    const renewed = { ...subscription, endpoint: "https://push.test/renewed-phone" }
    await installed.setPushSubscription(device.id, renewed)
    await waitFor(() => dev.pushTargets()[0]?.subscription.endpoint === renewed.endpoint)
    expect(installed.pushTargets()[0]?.subscription).toEqual(renewed)
    await dev.forgetPushSubscription(device.id, subscription)
    expect(dev.pushTargets()[0]?.subscription).toEqual(renewed)
    await dev.forgetPushSubscription(device.id, renewed)
    await viewWhere(installed, (view) => view.devices[0]?.notifies === false)
    expect(installed.pushTargets()).toEqual([])
    expect(dev.pushTargets()).toEqual([])
    expect(dev.view().devices[0]?.notifies).toBe(false)
    await dev.setPushSubscription(device.id, renewed)
    await viewWhere(dev, (view) => view.devices[0]?.notifies === true)
    await viewWhere(installed, (view) => view.devices[0]?.notifies === true)
    expect(dev.pushTargets()[0]?.subscription).toEqual(renewed)
    await installed.setPushSubscription(device.id, subscription)
    await viewWhere(dev, (view) => view.devices[0]?.notifies === true)
    await installed.setPushSubscription(device.id, undefined)
    await viewWhere(dev, (view) => view.devices[0]?.notifies === false)
    expect(installed.pushTargets()).toEqual([])
    expect(dev.pushTargets()).toEqual([])
    await dev.setPushSubscription(device.id, subscription)
    await viewWhere(installed, (view) => view.devices[0]?.notifies === true)
    await installed.revokeDevice(device.id)
    expect(installed.pushTargets()).toEqual([])
    expect(dev.pushTargets()[0]?.subscription).toEqual(subscription)
    await dev.renameDevice(device.id, "still subscribed")
    expect(dev.pushTargets()[0]?.subscription).toEqual(subscription)
    await installed.forgetPushSubscription(device.id, subscription)
    await viewWhere(dev, (view) => view.devices[0]?.notifies === false)
    expect(dev.pushTargets()).toEqual([])
    await dev.setPushSubscription(device.id, subscription)
    await pairDevice(stub.url, installed, "paired again after revocation", device)
    expect(installed.pushTargets()[0]?.subscription).toEqual(subscription)
  })
  test("records and forgets startable projects only through the account registry", async () => {
    const remote = createRemote()
    const { runtimeId } = await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.projects.length === 1)
    expect(JSON.parse(await Bun.file(join(userDataRoot, "auth", "remote.json")).text())).not.toHaveProperty("placements")
    expect(await remote.forgetProject(remote.view().projects[0]!.placementId)).toBe(true)
    expect(remote.view().projects).toEqual([])
    expect(remote.view().machine).toBeUndefined()
    await waitFor(() => stub.placements(runtimeId).length === 0)
    await expect(remote.openPairing()).rejects.toThrow("Reopen")
    await remote.dispose()
    remotes.splice(remotes.indexOf(remote), 1)
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    expect(registry.list()).toEqual([])
    const recovered = createRemote({ projectRegistry: registry })
    await viewWhere(recovered, (view) => view.devices.length === 1)
    expect(recovered.view().connection).toBe("off")
    registry.register(registry.open(projectRoot).id)
    await waitFor(() => stub.placements(runtimeId).length === 1)
  })

  test("an attach to the relay is no use of the project", async () => {
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    registry.record({ projectRoot, label: "project", lastAttachedAt: 1 })
    const remote = createRemote({ projectRegistry: registry })
    await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.connection === "connected")
    expect(registry.list().map((project) => project.lastAttachedAt)).toEqual([1])
  })

  test("an unpaired lane lists and forgets the account's project without creating an identity or connecting", async () => {
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    registry.record({ projectRoot, label: "project" })
    const remote = createRemote({ projectRegistry: registry })
    const view = await viewWhere(remote, (current) => current.projects.length === 1)
    expect(view.connection).toBe("off")
    expect(stub.runtimes.size).toBe(0)
    expect(await remote.forgetProject(view.projects[0]!.placementId)).toBe(true)
    expect(remote.view().projects).toEqual([])
    expect(readRemotePairingStore(userDataRoot, "installed").identity).toBeUndefined()
  })

  test("removes a forgotten project from the view as soon as the account registry changes", async () => {
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    registry.record({ projectRoot, label: "project" })
    const remote = createRemote({ projectRegistry: registry })
    // Opening a window loads the store and the project list.
    await remote.openPairing()
    expect(remote.view().projects).toHaveLength(1)

    // The account and this placement share one registry, whose writes reach the view as they commit.
    registry.forget(registry.open(projectRoot).id)

    await viewWhere(remote, (view) => view.projects.length === 0, 500)
  })

  test("shows each project that this service has open as open, follows its close, and forgets it only then", async () => {
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    const otherRoot = mkdirSync(join(projectRoot, "other"), { recursive: true })!
    const own = registry.record({ projectRoot, label: "own" }).id
    const other = registry.record({ projectRoot: otherRoot, label: "other" }).id
    const open = new Set<ProjectId>([own, other])
    const listeners = new Set<(id: ProjectId) => void>()
    const projectStates = createProjectStates({
      service: () => ({
        project: (id) => open.has(id) ? { state: "open", runtime: { dispose: async () => {} } } : undefined,
        watch(listener) { const heard = (id: ProjectId) => listener(id, undefined); listeners.add(heard); return () => { listeners.delete(heard) } },
      }),
      registry, forgotten: () => {},
    })
    const remote = createRemote({ projectRegistry: registry, projectStates })
    const states = () => Object.fromEntries(remote.view().projects.map((project) => [project.projectLabel, project.state]))
    await viewWhere(remote, (view) => view.projects.length === 2)
    expect(states()).toEqual({ own: "open", other: "open" })

    const { placementId: otherPlacement } = remote.view().projects.find((project) => project.projectLabel === "other")!
    await expect(remote.forgetProject(otherPlacement)).rejects.toThrow("A Flywheel process has other open. A project stays open while work runs in it, and for 20 minutes after its last tab closes.")
    expect(states()).toEqual({ own: "open", other: "open" })

    open.delete(other)
    for (const listener of listeners) listener(other)
    expect(states()).toEqual({ own: "open", other: "asleep" })
    expect(await remote.forgetProject(otherPlacement)).toBe(true)
    expect(states()).toEqual({ own: "open" })
  })

  test("a pairing that fails before the device is recorded withdraws its code and says why until the next window opens", async () => {
    const remote = createRemote()
    // Another paired device keeps the link up, so no new attach clears the failure.
    await pairDevice(stub.url, remote)
    await viewWhere(remote, (view) => view.devices.length === 1 && view.pairing === null)
    const first = await remote.openPairing()
    await waitFor(() => stub.pairingWindows.size === 1)
    const channel = await openPairing(stub.url, parsePairingCodeUrl(first.code), await deviceIdentity())
    await Effect.runPromise(channel.established)
    await channel.close()

    const failed = await viewWhere(remote, (view) => view.pairing === null)
    expect(failed.lastError).toBe("pairing failed: the device left before the pairing exchange finished")
    expect(failed.connection).toBe("connected")

    const second = await remote.openPairing()
    expect(second.windowId).not.toBe(first.windowId)
    expect(remote.view()).toMatchObject({ pairing: { windowId: second.windowId }, lastError: null })
  })

  test("a device that leaves while the machine records it is paired, not a failed pairing", async () => {
    const left = Promise.withResolvers<void>()
    const remote = createRemote({
      connectWebSocket: (url) => {
        const socket = new WebSocket(url)
        if (url.includes("/channel/")) socket.addEventListener("close", () => left.resolve())
        return socket
      },
    })
    const code = parsePairingCodeUrl((await remote.openPairing()).code)
    await waitFor(() => stub.pairingWindows.size === 1)
    const write = pairingStore.mutateRemotePairingStore
    using _held = spyOn(pairingStore, "mutateRemotePairingStore").mockImplementation(async (...args) => { await left.promise; await write(...args) })
    const device = await deviceIdentity()
    const channel = await openPairing(stub.url, code, device)
    await Effect.runPromise(channel.established)
    await Effect.runPromise(channel.write(text(JSON.stringify({ type: "pair.request", label: "Phone" }))))
    await viewWhere(remote, (view) => view.pairing === null)
    await channel.close()
    await viewWhere(remote, (view) => view.devices.length === 1)
    // The answer fails just after the device is recorded.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(remote.view()).toMatchObject({ devices: [{ id: device.id }], lastError: null })
  })

  test("a registry change costs no read in any open placement, however many are open", async () => {
    const registry = createAccountProjectRegistry(accountAt(userDataRoot))
    registries.push(registry)
    const folders = Array.from({ length: 6 }, (_, index) => join(projectRoot, `project-${index}`))
    for (const folder of folders) mkdirSync(folder)
    const watchers = new Set<Parameters<typeof registry.watch>[0]>()
    let lists = 0
    const counted = { ...registry, list: () => { lists += 1; return registry.list() }, watch: (watcher: Parameters<typeof registry.watch>[0]) => { watchers.add(watcher); return registry.watch(watcher) } }
    const storeReads = spyOn(pairingStore, "readRemotePairingStore")
    try {
      const placements = Array.from({ length: 6 }, (_, index) => createRemote({ projectRegistry: counted, at: folders[index]! }))
      // Each placement follows the registry once its startup has loaded the store.
      await waitFor(() => watchers.size === placements.length && lists === placements.length)
      const listsBefore = lists
      const readsBefore = storeReads.mock.calls.length
      for (const folder of folders) registry.register(registry.open(folder).id)
      expect(lists - listsBefore).toBe(0)
      expect(storeReads.mock.calls.length - readsBefore).toBe(0)
      for (const placement of placements) expect(placement.view().projects).toHaveLength(folders.length)
    } finally {
      storeReads.mockRestore()
    }
  })

  test("a protocol version refusal keeps asking under one alert and clears it once the relay admits the machine", async () => {
    await mutateRemotePairingStore(userDataRoot, "installed", (store) => {
      store.devices = [{ id: "d".repeat(43), label: "Phone", publicKey: "AAAA", pairedAt: 1 }]
    })
    stub.refuseRuntime = "protocol_version"
    const remote = createRemote()
    await viewWhere(remote, (view) => view.lastError !== null && view.connection === "off")
    expect(remote.view().lastError).toContain("update Flywheel with `flywheel update`")
    // A store write is the owner asking again while the device still wants
    // the link: it wakes the long wait early, the relay still refuses, and
    // the alert already raised is not raised again.
    await mutateRemotePairingStore(userDataRoot, "installed", () => {})
    await waitFor(() => stub.attachAttempts === 2)
    await viewWhere(remote, (view) => view.connection === "off")
    const raised = notifications.filter((operation) => operation.type === "raise")
    expect(raised).toHaveLength(1)
    expect(raised[0]?.type === "raise" ? raised[0].occurrence.title : undefined).toBe("Remote relay speaks a different protocol version")
    // The relay is deployed at a version that admits this build.
    stub.refuseRuntime = undefined
    await mutateRemotePairingStore(userDataRoot, "installed", () => {})
    const view = await viewWhere(remote, (current) => current.connection === "connected")
    expect(view.lastError).toBeNull()
    expect(stub.attachAttempts).toBe(3)
    expect(notifications.filter((operation) => operation.type === "raise")).toHaveLength(1)
    expect(notifications.at(-1)).toEqual({ type: "resolve", sourceId: "remote.relay" })
  })

  test("an identity refusal parks the channel until the owner asks again", async () => {
    stub.refuseRuntime = "bad_signature"
    const remote = createRemote()
    await remote.openPairing()
    await viewWhere(remote, (view) => view.lastError !== null && view.connection === "off")
    expect(stub.attachAttempts).toBe(1)
    // Cancelling and reopening against a relay that still refuses is a new
    // episode: the alert resolves with the link and is raised again.
    await remote.cancelPairing()
    await remote.openPairing()
    await waitFor(() => stub.attachAttempts === 2)
    await viewWhere(remote, (view) => view.lastError !== null && view.connection === "off")
    const relay = notifications.filter((operation) => operation.type === "resolve" ? operation.sourceId === "remote.relay" : operation.type === "raise" && operation.occurrence.sourceId === "remote.relay")
    const title = (operation: NotificationEpisodeInput | undefined) => operation?.type === "raise" ? operation.occurrence.title : undefined
    expect(relay.map((operation) => operation.type)).toEqual(["raise", "resolve", "raise"])
    expect(title(relay[2])).toBe(title(relay[0]))
    stub.refuseRuntime = undefined
    await remote.cancelPairing()
    await remote.openPairing()
    await viewWhere(remote, (view) => view.connection === "connected")
    expect(stub.attachAttempts).toBe(3)
  })

  test("a refusal's error and alert end once nothing wants the link", async () => {
    await mutateRemotePairingStore(userDataRoot, "installed", (store) => {
      store.devices = [{ id: "d".repeat(43), label: "Phone", publicKey: "AAAA", pairedAt: 1 }]
    })
    stub.refuseRuntime = "bad_signature"
    const remote = createRemote()
    await viewWhere(remote, (view) => view.lastError !== null && view.connection === "off")
    await remote.revokeDevice("d".repeat(43))
    await viewWhere(remote, (view) => view.devices.length === 0 && view.lastError === null, 1_000)
    expect(notifications.at(-1)).toEqual({ type: "resolve", sourceId: "remote.relay" })
  })

})
