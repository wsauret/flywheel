import { createHash } from "node:crypto"
import { Cause, Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import { Socket } from "effect/socket"

import { ProjectHeldError, projectHolder } from "../../app-service/runtime/project-serving-lane.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import type { AccountProjectClone } from "../../app-service/account/project-management/account-project-clone.js"
import { entryName, type ProjectId } from "../../../infra/projects/project-records.js"
import type { AccountProject, AccountProjectRegistry } from "../../app-service/account/account-project-registry.js"
import { powerReserved, type AccountService } from "../../app-service/account/account-service.js"
import type { RelayChannelSocket } from "../../../protocol/modules/remote/relay-channel.js"
import { decodeJsonFrame, DEFAULT_REMOTE_APP_ORIGIN, fromBase64Url, type OpenFrame, type Placement } from "../../../protocol/modules/remote/relay-protocol.js"
import { decodeRemoteAccountRequest, type RemoteAccountAnswer, type RemoteAccountRequest } from "../../../protocol/modules/remote/account-requests.js"
import type { AccountModuleRequestServer, AccountModuleServiceOptions } from "../../app-service/account/projects/account-module-services.js"
import { webProjectOffer } from "../../../protocol/runtime/project-offers.js"
import { decodeMachineRequest, machinePlacementId, type MachineAnswer, type MachineRequest } from "../../../protocol/modules/remote/project-creation.js"
import { sealedSocket } from "../../../protocol/modules/remote/sealed-socket.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../protocol/runtime-liveness.js"
import { bridgeExternalPromise } from "../../agent-runtime/external-promise-bridge.js"
import { defaultRelayUrl, mutateRemotePairingStore, onRemoteStoresWritten, readRemotePairingStore, type PairedDevice } from "./remote-pairing-store.js"
import { createPairingWindow, exchangePairing, machineName, PAIRING_WINDOW_MS, type PairingWindow } from "./pairing/remote-pairing-exchange.js"
import { createRelayControlChannel, linkConnection, linkFailure, type RelayControlChannel, type RelayLink, type ServedClient } from "./relay-control-channel.js"
import { dialRelayDataChannel } from "./relay-data-channel.js"
import { ensureRemoteIdentity, remoteIdentityFrom, type RemoteIdentity } from "./pairing/remote-identity.js"
import { transferProject } from "./pairing/project-transfer.js"
import type { KeepAwake } from "./keep-awake.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { projectInUse } from "../../../protocol/runtime/project-holder.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { createBackgroundLane, durationMs } from "../../../infra/diagnostics/operation-log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"

const log = Log.create({ service: "account-relay" })

/** How long a device may take to seal the machine channel and name its
 *  repository. */
const CREATE_REQUEST_TIMEOUT_MS = 30_000
/** How long one device's repeated machine channel failures count before the
 *  count is recorded. */
const MACHINE_CHANNEL_FAILURE_WINDOW_MS = 10 * 60_000

interface OpenedProject { dispose(): Promise<void> }
/** One creation a device asked for: `cloned` settles once the clone is
 *  recorded, `opened` once the project is open. */
interface ProjectCreation {
  readonly cloned: Promise<AccountProject>
  readonly opened: Promise<void>
}
/** The dormant placement of one project. The relay reads a placement only when
 *  its channel attaches, so another label takes another channel. */
interface ProjectAnnouncement {
  readonly label: string
  readonly channel: RelayControlChannel
}
/** How a pairing window ended: the answer each request still waiting on it
 *  ends with, the last request leaving, or the pairing failing. */
type PairingEnd =
  | Extract<RemoteAccountAnswer, { readonly type: "paired" | "expired" | "stopped" }>
  | { readonly type: "withdrawn" }
  | { readonly type: "failed"; readonly error: Error }
/** One pairing window on the machine placement and its one lifecycle.
 *  `scope` owns the window's expiry and every exchange on it, so closing it
 *  interrupts and joins them. The window is open while it is the service's
 *  `pairing`; an exchange that claims it, or any end, withdraws it. */
interface MachinePairing {
  readonly window: PairingWindow
  readonly relayUrl: string
  readonly scope: Scope.Closeable
  readonly ended: PromiseWithResolvers<PairingEnd>
  end?: PairingEnd
  closed?: Promise<void>
  /** Each waiting request's listener for the machine placement's relay state. */
  readonly listeners: Set<(update: Extract<RemoteAccountAnswer, { readonly type: "relay" }>) => void>
}

export interface AccountRelayService {
  busy(): boolean
  /** Called after the account publishes opening, before live project services start. */
  prepareProject(id: ProjectId): Promise<void>
  /** The account's Keep awake for phone references by project. `held`
   *  answers whether a phone's wake holds the project awake. `hold` holds
   *  an open project awake, as a phone's wake of it does, until the
   *  project closes: a successor calls it for a project the phone kept awake
   *  under the previous build while that build handed its commands over. */
  readonly phoneKeepAwake: { held(id: ProjectId): boolean; hold(id: ProjectId): Promise<void> }
  /** Serves `flywheel remote` (`RemoteAccountRequest`): pairs a device
   *  through the machine placement, revokes a device, or forgets a project.
   *  Each change is written once here, and every placement of this process
   *  applies it as the write commits. */
  readonly serveRequest: AccountModuleRequestServer
  dispose(): Promise<void>
}

/** Owns the account's relay announcements in the account process: one
 *  dormant placement for each recorded project that is not open, which opens
 *  the project through AccountService when a device attaches, and the machine
 *  placement, through which a paired device creates a project from a
 *  repository (`project-creation.ts`) and pairs a device for `flywheel
 *  remote pair`. */
export function createAccountRelayService(options: {
  readonly userDataRoot: string
  readonly lane: ServeLane
  readonly version: string
  /** The web client this service serves; every placement it announces names
   *  it and answers the relay's requests for it. */
  readonly client?: () => Promise<ServedClient | undefined>
  readonly registry: AccountProjectRegistry
  readonly projects: AccountService<OpenedProject>
  /** The account's one clone owner, which a device's request reaches through
   *  the machine placement. */
  readonly projectClone: Pick<AccountProjectClone, "clone">
  readonly webSessions?: AccountModuleServiceOptions<OpenedProject>["webSessions"]
  readonly projectOffers?: AccountModuleServiceOptions<OpenedProject>["projectOffers"]
  readonly keepAwake: KeepAwake
  readonly connectWebSocket?: (url: string) => RelayChannelSocket
  readonly pairingWindowMs?: number
}): AccountRelayService {
  const connect = options.connectWebSocket ?? ((url: string) => new WebSocket(url))
  const announcements = new Map<ProjectId, ProjectAnnouncement>()
  const awakeProjects = new Set<ProjectId>()
  // Each machine channel a device opened, owned until it ends or the service stops.
  const channelWork = Scope.makeUnsafe("parallel")
  // Phone opens outlive the dormant control that hands ownership to the
  // project. Disposal joins them; clones belong to the clone owner.
  const openings = new Set<Promise<unknown>>()
  const trackOpening = <T>(opening: Promise<T>): Promise<T> => {
    const settled = opening.then(() => {}, () => {})
    openings.add(settled)
    void settled.then(() => openings.delete(settled))
    return opening
  }
  let devices: readonly string[] = []
  let relayUrl = defaultRelayUrl(options.lane)
  let identity: RemoteIdentity | undefined
  let pairing: MachinePairing | undefined
  const windows = new Set<MachinePairing>()
  let machineLink: RelayLink = { kind: "off" }
  let disposed = false
  const reconciliation = createBackgroundLane(log, "relay announcements")
  // A device whose client is older than the machine placement attaches to it
  // as if it were a project and retries on its backoff without end. Each
  // device's failures record once, then as one count for each window.
  const machineChannelFailures = coalesceRepeats<string>({
    windowMs: MACHINE_CHANNEL_FAILURE_WINDOW_MS,
    first: (device, error) => log.warn("relay machine channel failed", { device, error }),
    repeated: (device, repeats) => log.warn("relay machine channel failed again", { device, count: repeats.count, windowMs: repeats.windowMs }),
  })
  const dormant = (id: ProjectId): boolean => {
    const slot = options.projects.project(id)
    // A close can fail after withdrawing its live control. Keep that fenced
    // project reachable for another release attempt, not for device wake.
    return slot === undefined || (slot.state === "failed" && (slot.runtime === undefined || options.projects.released(id)))
  }

  /** The relay admits a device by the list it last heard, which can trail a
   *  revocation, so the store decides at the moment of each open. */
  const pairedDevice = (deviceId: string | undefined): PairedDevice | undefined =>
    readRemotePairingStore(options.userDataRoot, options.lane).devices.find((device) => device.id === deviceId)
  const requireIdentity = async (): Promise<RemoteIdentity> => {
    identity ??= await remoteIdentityFrom(readRemotePairingStore(options.userDataRoot, options.lane))
    return identity
  }
  const wanted = () => !disposed && devices.length > 0
  const holdAwake = async (id: ProjectId): Promise<void> => {
    if (awakeProjects.has(id)) return
    awakeProjects.add(id)
    // The hold is idempotent and owns whether an inhibitor lives, so each newly
    // held project is a point at which a hold that gave up tries again.
    await options.keepAwake.hold()
  }
  const tryHoldAwake = (id: ProjectId) => holdAwake(id).catch(() => { awakeProjects.delete(id) })
  const releaseAwake = async (id: ProjectId): Promise<void> => {
    if (!awakeProjects.delete(id) || awakeProjects.size > 0) return
    await options.keepAwake.release()
  }
  // Each channel resolves the identity before it reads its placement.
  const placementIdentity = (): RemoteIdentity => {
    if (identity === undefined) throw new Error("the placement has no identity yet")
    return identity
  }
  const placement = (project: AccountProject): Placement => ({
    id: placementIdentity().placementId(project.address.name),
    projectLabel: project.label,
    version: options.version,
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    state: "dormant",
  })

  const announce = (project: AccountProject): RelayControlChannel => createRelayControlChannel({
    relayUrl: () => relayUrl,
    identity: requireIdentity,
    placement: () => placement(project),
    ...(options.client === undefined ? {} : { client: options.client }),
    devices: () => devices,
    wanted: () => wanted() && dormant(project.id),
    connect,
    // The channel records its own failures; a dormant announcement has
    // no status to publish.
    onLink: () => {},
    onOpen: async (frame, send) => {
      if (frame.kind !== "device") return
      if (pairedDevice(frame.deviceId) === undefined) {
        log.warn("dormant project wake refused", { projectId: project.id, device: frame.deviceId, reason: "device not paired" })
        send({ type: "decline", channelId: frame.channelId, reason: "start_failed" })
        return
      }
      if (options.registry.read(project.id) === undefined || options.projects.released(project.id)) {
        send({ type: "decline", channelId: frame.channelId, reason: "start_failed" })
        return
      }
      await trackOpening((async () => {
        send({ type: "decline", channelId: frame.channelId, reason: "starting" })
        const started = performance.now()
        log.info("device woke a dormant project", { projectId: project.id, device: frame.deviceId })
        try {
          // Register with the canonical opening before waiting for the inhibitor.
          await Promise.all([options.projects.open(project.id, "device wake"), holdAwake(project.id)])
        } catch (error) {
          log.warn("project a device woke did not open", { projectId: project.id, device: frame.deviceId, durationMs: durationMs(started), error: errorMessage(error), errorDetail: errorDetail(error) })
          // The dormant control has handed ownership to the project before
          // fallible startup. The account's machine control stays attached.
          machine.send({ type: "decline", channelId: frame.channelId, reason: "start_failed" })
          await releaseAwake(project.id)
        }
      })())
    },
  })

  /** Opens a project a device created and holds the machine awake for it,
   *  as a phone's wake does. */
  const openCreated = async (project: AccountProject): Promise<void> => {
    // Remote access stopped while the clone ran: the clone is recorded, and
    // the project waits asleep in the list.
    if (disposed) throw new Error(`The machine cloned ${project.label}, and it waits in the list until it is chosen.`)
    await holdAwake(project.id)
    try {
      await options.projects.open(project.id, "repository clone")
    } catch (error) {
      await releaseAwake(project.id)
      log.warn("project a device created did not open", { projectId: project.id, error: errorMessage(error), errorDetail: errorDetail(error) })
      throw new Error(`The machine cloned ${project.label} but could not open it. Choose it to try again.`, { cause: error })
    }
  }

  /** Clones a repository, then opens the project it became. The clone
   *  belongs to the account's clone owner, which stops it when the account
   *  service stops. */
  const createProject = (repository: string): ProjectCreation => {
    const cloned = powerReserved() ? Promise.reject(new Error("This machine is stopping.")) : options.projectClone.clone(repository)
    const opened = trackOpening(cloned.then(openCreated))
    // A device that left before the answer awaits neither; the outcome is
    // logged where it happened.
    opened.catch(() => {})
    return { cloned, opened }
  }

  /** Resolve only ids that this pairing currently offers. A saved id, a
   *  project name, or the other lane's id confers no authority here. */
  const controlProject = async (runtime: RemoteIdentity, request: Extract<MachineRequest, { type: "project.control" | "project.forget" | "project.color" }>): Promise<MachineAnswer> => {
    const checkingRemoval = request.type === "project.control" && request.removal === "confirm" && (request.action === "status" || request.action === "cancel")
    // A missing folder hides the row without removing this lane's listing.
    const { registry, lane } = options
    const id = checkingRemoval || (request.type === "project.control" && request.action === "stopTracking")
      ? registry.ids().find((candidate) => registry.listedIn(candidate, lane) && runtime.placementId(registry.entry(candidate).address.name) === request.placementId)
      : registry.list().find((entry) => runtime.placementId(entry.address.name) === request.placementId)?.id
    if (request.type === "project.forget") {
      if (!options.webSessions) return { type: "project.failed", message: "This machine cannot remove projects." }
      return { type: "project.forgot", outcome: id ? options.webSessions.forget(id) : "unknown" }
    }
    if (!id) {
      if (checkingRemoval) return { type: "project.state", state: "untracked" }
      return { type: "project.failed", message: "This machine no longer offers that project. Choose it again in Machines." }
    }
    if (request.type === "project.color") {
      if (!options.webSessions) return { type: "project.failed", message: "This machine cannot change project colors." }
      try {
        options.webSessions.setProjectColor(id, request.slot)
        return { type: "project.colored" }
      } catch {
        return { type: "project.failed", message: "Could not save the project color." }
      }
    }
    if (request.action === "open") return openForDevice(id)
    try {
      const state = await options.projects.release(id, request.action)
      // The queued close can finish while this status or cancel waits its turn.
      if (checkingRemoval && !registry.listedIn(id, lane)) return { type: "project.state", state: "untracked" }
      if (request.removal && state === "waiting" && options.projects.removalPending(id)) return { type: "project.state", state: "removing" }
      return { type: "project.state", state }
    } catch {
      if (checkingRemoval || request.action === "stopTracking" || (request.removal && options.projects.removalPending(id))) {
        return { type: "project.failed", reason: "removing", message: "Could not confirm removal. Check the project status and try again." }
      }
      return { type: "project.failed", message: "Could not confirm release. Check the project status and try again." }
    }
  }

  const openForDevice = async (id: ProjectId, destination?: RemoteIdentity): Promise<MachineAnswer> => {
    try {
      // Keep-awake is best effort. Only the account's explicit open decides
      // success and records the listing, including when it joins a live slot.
      await trackOpening(Promise.all([
        options.projects.open(id, "explicit open"),
        tryHoldAwake(id),
      ]).then(() => {}))
      if (destination) return { type: "project.opened", placementId: destination.placementId(options.registry.entry(id).address.name) }
      return { type: "project.state", state: "open" }
    } catch (cause) {
      await releaseAwake(id)
      if (cause instanceof ProjectHeldError) {
        const owner = projectHolder(options.registry.folders(id).stateDir)
        if (owner === "installed" || owner === "dev") {
          return { type: "project.failed", reason: "held", message: `This project is open in the ${owner} lane. In Machines, choose Release under ${machineName(owner)}, then open it here.` }
        }
      }
      return { type: "project.failed", message: "Could not start Flywheel on this machine. Open the project to try again." }
    }
  }

  /** One device's channel to the machine placement: seal it to the device's
   *  recorded key, read its one request, and answer on the sealed socket. */
  const handleMachineOpen = (frame: OpenFrame): Effect.Effect<void> => Effect.scoped(Effect.gen(function*() {
    const runtimeIdentity = yield* bridgeExternalPromise(requireIdentity).owned
    const { ws, streams } = yield* dialRelayDataChannel({ connect, relayUrl, runtimeId: runtimeIdentity.runtimeId, frame, control: machine, stopping: () => disposed })
    const refuse = () => {
      log.warn("relay machine channel refused", { device: frame.deviceId, reason: "device not paired" })
      ws.close(1008, "device not paired")
    }
    const device = pairedDevice(frame.deviceId)
    if (device === undefined) return refuse()
    const inner = yield* Socket.fromTransformStream(Effect.succeed(streams))
    const sealed = sealedSocket(inner, { role: "runtime", publicKey: runtimeIdentity.publicKey, sign: runtimeIdentity.sign }, { kind: "paired", publicKey: fromBase64Url(device.publicKey) })
    const request = yield* Deferred.make<MachineRequest, Error>()
    const reader = yield* Effect.forkScoped(Stream.runForEach(Socket.toStream(sealed.socket), (bytes) => Effect.sync(() => {
      try {
        Deferred.doneUnsafe(request, Effect.succeed(decodeJsonFrame(decodeMachineRequest, new TextDecoder().decode(bytes))))
      } catch {
        Deferred.doneUnsafe(request, Effect.fail(new Error("the device sent a request this machine cannot read")))
      }
    })), { startImmediately: true })
    const { write: send } = yield* sealed.socket.writer
    // A sealed writer waits for the next reader after disconnect. A machine
    // request has no next reader, including when revocation races disconnect.
    const ended = Fiber.await(reader).pipe(Effect.andThen(Effect.fail(new Error("The device disconnected."))))
    const write = (bytes: Uint8Array) => Effect.raceFirst(send(bytes), ended)
    // A device that left meanwhile hears nothing; the creation goes on.
    const answer = (message: MachineAnswer) => write(new TextEncoder().encode(JSON.stringify(message))).pipe(Effect.ignore)
    yield* sealed.established.pipe(Effect.timeoutOrElse({ duration: CREATE_REQUEST_TIMEOUT_MS, orElse: () => Effect.fail(new Error("the device did not complete the handshake in time")) }))
    const asked = yield* Deferred.await(request).pipe(Effect.timeoutOrElse({ duration: CREATE_REQUEST_TIMEOUT_MS, orElse: () => Effect.fail(new Error("the device did not send a request in time")) }))
    machineChannelFailures.end(device.id)
    // A person can revoke the device while its handshake or its request is on
    // the way. The feed checks for itself, because it also ends at a later
    // revocation and reports each with a frame of its own.
    const current = pairedDevice(device.id)
    if (asked.type !== "account.feed" && (current?.publicKey !== device.publicKey || current.pairedAt !== device.pairedAt)) return refuse()
    if (asked.type === "project.offers" || asked.type === "project.add") {
      if (!options.projectOffers) return
      const offers = options.projectOffers(`${device.id}:${device.pairedAt}`)
      const respond = async () => {
        if (asked.type === "project.offers") return (await offers.read()).map(webProjectOffer)
        const result = await trackOpening(offers.add({ kind: "offer", id: asked.id }))
        if (result.kind === "refused") return { kind: result.kind, reason: result.reason }
        const id = entryName(result.project)
        const project = runtimeIdentity.placementId(options.registry.entry(id).address.name)
        await tryHoldAwake(id)
        return { kind: result.kind, project }
      }
      // A local read error can contain a path. Close without a reply so the
      // device reports an unsuccessful exchange, not an empty list.
      const response = yield* bridgeExternalPromise(() => respond().catch(() => undefined)).owned
      if (response === undefined) return
      yield* write(new TextEncoder().encode(`${JSON.stringify(response)}\n`))
    } else if (asked.type === "account.feed") {
      const sessions = options.webSessions
      if (!sessions) return
      const paired = () => pairedDevice(device.id)?.publicKey === device.publicKey
      let revoked = false
      const feed = bridgeExternalPromise(async (closed) => {
        const check = () => {
          if (paired()) return
          revoked = true
          feed.stop()
        }
        check()
        if (revoked) return
        const unsubscribe = onRemoteStoresWritten(options.userDataRoot, check)
        try {
          // Finish a write already in flight before reporting revocation.
          await sessions.serve((lines) => Effect.runPromise(write(lines)), closed, (id) => {
            const project = options.registry.read(id)
            return project && runtimeIdentity.placementId(project.address.name)
          })
        } finally {
          unsubscribe()
        }
      })
      yield* Effect.raceFirst(feed.owned, Fiber.await(reader))
      if (!revoked) return
      // A web feed write contains at least one line. Reserve an empty sealed
      // frame for a revoked pairing, distinct from a network disconnect.
      yield* write(new Uint8Array())
    } else if (asked.type === "project.control" || asked.type === "project.forget" || asked.type === "project.color") {
      yield* answer(yield* Effect.promise(() => controlProject(runtimeIdentity, asked)))
    } else if (asked.type === "placement.resolve") {
      // Releases before 2026-11-25 announced the unkeyed SHA-256 of the root,
      // which a device's saved selection still holds. Current devices retry
      // unanswered requests, so this handler must outlive the sender.
      const project = options.registry.list().find((candidate) => createHash("sha256").update(candidate.address.name).digest("base64url") === asked.placementId)
      log.info("device resolved an earlier placement id", { device: device.id, found: project !== undefined })
      yield* answer({ type: "placement.resolved", ...(project === undefined ? {} : { placementId: runtimeIdentity.placementId(project.address.name) }) })
    } else if (asked.type !== "project.create") {
      const offered = (id: ProjectId) => announcements.get(id)?.channel.connected() === true && options.registry.listedIn(id, options.lane)
      const transfer = () => transferProject(options, device, runtimeIdentity, asked, offered, (id) => openForDevice(id, runtimeIdentity))
        .catch(() => ({ type: "project.failed" as const, message: "Could not confirm release. Check both lists in Machines." }))
      yield* answer(yield* bridgeExternalPromise(transfer).owned)
    } else {
      log.info("device asked to create a project", { device: device.id })
      const creation = createProject(asked.repository)
      const outcome = yield* Effect.exit(Effect.gen(function*() {
        const project = yield* Effect.tryPromise({ try: () => creation.cloned, catch: (error) => error })
        const named = { placementId: runtimeIdentity.placementId(project.address.name), projectLabel: project.label }
        yield* answer({ type: "project.opening", ...named })
        yield* Effect.tryPromise({ try: () => creation.opened, catch: (error) => error })
        yield* answer({ type: "project.created", ...named })
      }))
      if (Exit.isFailure(outcome)) yield* answer({ type: "project.failed", message: errorMessage(Cause.squash(outcome.cause)) })
    }
    // The device closes once it has the answer. Waiting for that, bounded,
    // keeps the answer from being cut off by our own close.
    yield* Effect.promise(() => streams.closed).pipe(Effect.timeoutOption(CREATE_REQUEST_TIMEOUT_MS))
  }).pipe(Effect.catchCause((cause) => Effect.sync(() => {
    if (!disposed) machineChannelFailures.observe(frame.deviceId ?? "unnamed device", String(cause))
  }))))

  /** The machine placement: announced while a device is paired, whatever
   *  projects exist, so a machine with none still offers to create one. It
   *  carries the machine's name, which paired devices adopt as the machine's
   *  label, so a renamed machine needs no new pairing. */
  const machine = createRelayControlChannel({
    relayUrl: () => (pairing ?? [...windows].at(-1))?.relayUrl ?? relayUrl,
    identity: requireIdentity,
    placement: () => ({ id: machinePlacementId(placementIdentity().runtimeId), projectLabel: machineName(options.lane), version: options.version, protocolVersion: RUNTIME_PROTOCOL_VERSION, state: "live" }),
    ...(options.client === undefined ? {} : { client: options.client }),
    devices: () => devices,
    wanted: () => wanted() || (!disposed && windows.size > 0),
    connect,
    // The channel records its own failures; a pairing request shows them.
    onLink: (link) => {
      machineLink = link
      if (link.kind === "attached" && pairing) link.send({ type: "pairing.open", windowId: pairing.window.windowId, expiresAt: pairing.window.expiresAt })
      tellRelay()
    },
    onOpen: async (frame) => {
      if (disposed) return
      if (frame.kind === "pairing") {
        const current = pairing
        if (current === undefined || current.window.windowId !== frame.windowId) log.warn("relay opened a pairing channel for a window the machine does not hold", { windowId: frame.windowId })
        else Effect.runSync(Effect.forkIn(handlePairingOpen(current, frame), current.scope, { startImmediately: true }))
      } else if (frame.kind === "device") Effect.runSync(Effect.forkIn(handleMachineOpen(frame), channelWork, { startImmediately: true }))
    },
  })

  const relayAnswer = () => ({ type: "relay" as const, connection: linkConnection(machineLink), lastError: linkFailure(machineLink)?.error ?? null })
  const tellRelay = (): void => { for (const listener of pairing?.listeners ?? []) listener(relayAnswer()) }

  /** Stops offering an open window: the relay withdraws it. The machine
   *  placement stays while the window lives, so a claimed window's exchange
   *  keeps its relay. */
  const withdrawWindow = (current: MachinePairing): void => {
    if (pairing !== current) return
    pairing = undefined
    machine.send({ type: "pairing.close", windowId: current.window.windowId })
  }
  /** Records how the window ended, once; a later end is the same window
   *  closing for another reason and changes nothing. */
  const settleWindow = (current: MachinePairing, end: PairingEnd): void => {
    if (current.end !== undefined) return
    current.end = end
    current.ended.resolve(end)
    log.info("machine pairing window closed", { windowId: current.window.windowId, reason: end.type })
  }
  /** Interrupts and joins the window's expiry and exchanges; the machine
   *  placement then stays only while a device is paired. A fiber of the
   *  window that ends it does not await this, which would join itself. */
  const closeWindow = (current: MachinePairing): Promise<void> => {
    current.closed ??= Effect.runPromise(Scope.close(current.scope, Exit.void)).finally(() => {
      windows.delete(current)
      machine.reconcile("no paired devices")
    })
    return current.closed
  }
  const endWindow = (current: MachinePairing, end: PairingEnd): Promise<void> => {
    withdrawWindow(current)
    settleWindow(current, end)
    return closeWindow(current)
  }

  const openWindow = (through: string, runtimeIdentity: RemoteIdentity): MachinePairing => {
    const window = createPairingWindow({ appOrigin: DEFAULT_REMOTE_APP_ORIGIN, relayUrl: through, identity: runtimeIdentity, label: machineName(options.lane), expiresAt: Date.now() + (options.pairingWindowMs ?? PAIRING_WINDOW_MS) })
    const opened: MachinePairing = { window, relayUrl: through, scope: Scope.makeUnsafe("parallel"), ended: Promise.withResolvers(), listeners: new Set() }
    windows.add(opened)
    pairing = opened
    // A claimed window is no longer open, so its expiry leaves it to the commit.
    Effect.runSync(Effect.forkIn(Effect.sleep(window.expiresAt - Date.now()).pipe(Effect.andThen(Effect.sync(() => {
      if (pairing === opened) void endWindow(opened, { type: "expired" })
    }))), opened.scope, { startImmediately: true }))
    log.info("machine pairing window opened", { windowId: window.windowId, relay: new URL(through).host })
    machine.send({ type: "pairing.open", windowId: window.windowId, expiresAt: window.expiresAt })
    machine.reconcile("no paired devices")
    return opened
  }

  /** The channel the relay opened for an open window: the pairing exchange,
   *  which claims the window at its commit, after which the store write
   *  tells every placement of this process. The relay withdraws a window as a
   *  device uses it, so an exchange that fails ends the window. Runs in the
   *  window's scope. */
  const handlePairingOpen = (current: MachinePairing, frame: OpenFrame): Effect.Effect<void> => {
    let claimed = false
    return Effect.scoped(Effect.gen(function*() {
      const runtimeIdentity = yield* bridgeExternalPromise(requireIdentity).owned
      const { streams } = yield* dialRelayDataChannel({ connect, relayUrl: current.relayUrl, runtimeId: runtimeIdentity.runtimeId, frame, control: machine, stopping: () => disposed })
      yield* exchangePairing({
        userDataRoot: options.userDataRoot, lane: options.lane, relayUrl: current.relayUrl, identity: runtimeIdentity, window: current.window, streams, now: Date.now,
        claim: () => {
          if (pairing !== current) return false
          claimed = true
          withdrawWindow(current)
          return true
        },
        onCommitted: (device) => {
          log.info("remote device paired", { device: device.id, label: device.label })
          settleWindow(current, { type: "paired", label: device.label })
          void closeWindow(current)
        },
      })
    })).pipe(Effect.catchCause((cause) => Effect.sync(() => {
      const interrupted = Cause.hasInterruptsOnly(cause)
      if (claimed || !interrupted) {
        const reason = errorMessage(Cause.squash(cause))
        void endWindow(current, { type: "failed", error: new Error(claimed ? `The machine could not record the device: ${reason}` : `The device did not pair: ${reason}. Run \`flywheel remote pair\` again to show a new code.`) })
      }
      if (!interrupted) log.warn("remote pairing exchange failed", { error: String(cause) })
    })))
  }

  /** Opens the machine's pairing window, or joins the open one, and answers
   *  until the window ends: a device pairs, it expires, or the service stops.
   *  The window ends once no request waits on it. A request that names
   *  another relay than the open window's is refused. */
  const pair = async (relayOverride: string | undefined, answer: (answer: RemoteAccountAnswer) => Promise<void>, withdrawn: AbortSignal): Promise<void> => {
    const overrideProtocol = relayOverride === undefined ? "wss:" : URL.parse(relayOverride)?.protocol
    if (overrideProtocol !== "ws:" && overrideProtocol !== "wss:") throw new Error(`The relay must be a ws:// or wss:// URL, not ${relayOverride}`)
    await reconciliation.settled()
    const runtimeIdentity = await ensureRemoteIdentity(options.userDataRoot, options.lane)
    identity = runtimeIdentity
    if (withdrawn.aborted) return
    if (disposed) return answer({ type: "stopped" })
    if (pairing !== undefined && relayOverride !== undefined && relayOverride !== pairing.relayUrl) {
      throw new Error(`A pairing window through ${pairing.relayUrl} is already open. Pair through that relay, or run this again once that window closes.`)
    }
    const current = pairing ?? openWindow(relayOverride ?? relayUrl, runtimeIdentity)
    let answers = answer({ type: "pairing", code: current.window.code, expiresAt: current.window.expiresAt })
    const tell = (update: RemoteAccountAnswer): void => { answers = answers.then(() => answer(update)) }
    current.listeners.add(tell)
    tell(relayAnswer())
    const left = Promise.withResolvers<undefined>()
    const leave = (): void => left.resolve(undefined)
    withdrawn.addEventListener("abort", leave, { once: true })
    try {
      const end = await Promise.race([current.ended.promise, left.promise])
      if (end?.type === "failed") throw end.error
      if (end !== undefined && end.type !== "withdrawn") tell(end)
    } finally {
      withdrawn.removeEventListener("abort", leave)
      current.listeners.delete(tell)
      // A claimed window is no longer open; its commit ends it.
      if (current.listeners.size === 0 && pairing === current) await endWindow(current, { type: "withdrawn" })
      await answers
    }
  }

  const revoke = async (deviceId: string): Promise<RemoteAccountAnswer> => {
    let found = false
    await mutateRemotePairingStore(options.userDataRoot, options.lane, (store) => {
      found = store.devices.some((device) => device.id === deviceId)
      store.devices = store.devices.filter((device) => device.id !== deviceId)
    })
    if (!found) return { type: "result", kind: "rejected", message: `No paired device has the id ${deviceId}` }
    log.info("remote device revoked", { device: deviceId })
    return { type: "result", kind: "committed" }
  }

  const forget = async (projectRoot: string): Promise<RemoteAccountAnswer> => {
    const project = options.registry.list().find((candidate) => candidate.projectRoot === projectRoot)
    if (project === undefined) return { type: "result", kind: "rejected", message: `No project is recorded at ${projectRoot}` }
    if (!options.webSessions) return { type: "result", kind: "rejected", message: "This machine cannot remove projects." }
    if (options.webSessions.forget(project.id) === "in-use") return { type: "result", kind: "rejected", message: projectInUse(project.label) }
    return { type: "result", kind: "committed" }
  }

  const serve = async (request: RemoteAccountRequest, answer: (answer: RemoteAccountAnswer) => Promise<void>, withdrawn: AbortSignal): Promise<void> => {
    switch (request.type) {
      case "remote.pair.open": return pair(request.relayUrl, answer, withdrawn)
      case "remote.device.revoke": return answer(await revoke(request.deviceId))
      case "remote.project.forget": return answer(await forget(request.projectRoot))
    }
  }

  const reconcile = async (): Promise<void> => {
    if (disposed) return
    const store = readRemotePairingStore(options.userDataRoot, options.lane)
    relayUrl = store.relayUrl ?? defaultRelayUrl(options.lane)
    const before = devices
    devices = store.devices.map((device) => device.id)
    // An attached channel told the relay its devices only at attach; a
    // revoked device stays admitted there until it hears the new list.
    if (devices.join(",") !== before.join(",")) {
      const told = [machine, ...Array.from(announcements.values(), ({ channel }) => channel)].filter((channel) => channel.send({ type: "devices", devices }))
      log.info("relay device list changed", { devices: devices.length, placementsTold: told.length })
    }
    if (store.identity === undefined) identity = undefined
    for (const id of new Set([...announcements.keys(), ...options.registry.list().map((project) => project.id)])) await reconcileProject(id)
    machine.reconcile("no paired devices")
  }

  const withdrawAnnouncement = async (id: ProjectId, reason: string): Promise<void> => {
    await announcements.get(id)?.channel.dispose(reason)
    announcements.delete(id)
  }

  /** Announces the project under its current label while it is listed and not open. */
  const reconcileProject = async (id: ProjectId): Promise<void> => {
    if (disposed) return
    const project = dormant(id) ? options.registry.read(id) : undefined
    if (project === undefined) return withdrawAnnouncement(id, "project no longer dormant")
    if (announcements.get(id)?.label !== project.label) {
      await withdrawAnnouncement(id, "project label changed")
      announcements.set(id, { label: project.label, channel: announce(project) })
    }
    announcements.get(id)?.channel.reconcile("no paired devices")
  }

  const schedule = (): void => { reconciliation.runInBackground("reconcile", reconcile) }
  const scheduleProject = (id: ProjectId): void => { reconciliation.runInBackground("reconcile project", () => reconcileProject(id)) }
  const stopPairing = onRemoteStoresWritten(options.userDataRoot, schedule)
  const stopRegistry = options.registry.watch(scheduleProject)
  const stopProjects = options.projects.watch((id, project) => {
    if (project === undefined || project.state === "failed") void releaseAwake(id)
    scheduleProject(id)
  })
  schedule()
  return {
    busy: () => openings.size > 0 || windows.size > 0,
    async prepareProject(id) {
      await reconciliation.settled()
      await withdrawAnnouncement(id, "project opening")
    },
    serveRequest: (request, answer, withdrawn) => serve(decodeRemoteAccountRequest(request), answer, withdrawn),
    phoneKeepAwake: {
      held: (id) => awakeProjects.has(id),
      // A dormant project has no close to release the reference, so only an
      // open one takes it.
      hold: async (id) => { if (!disposed && !dormant(id)) await holdAwake(id) },
    },
    async dispose() {
      disposed = true
      // Every waiting request hears that the service stopped, after the join,
      // so a device whose commit was under way ends its window as paired.
      await Promise.all([...windows].map(async (current) => {
        withdrawWindow(current)
        await closeWindow(current)
        settleWindow(current, { type: "stopped" })
      }))
      stopPairing()
      stopRegistry()
      stopProjects()
      await reconciliation.settled()
      await Promise.all([...announcements.values()].map(({ channel }) => channel.dispose("account service stopping")))
      announcements.clear()
      await machine.dispose("account service stopping")
      await Effect.runPromise(Scope.close(channelWork, Exit.void))
      await Promise.all(openings)
      machineChannelFailures.end()
      awakeProjects.clear()
      await options.keepAwake.release()
    },
  }
}
