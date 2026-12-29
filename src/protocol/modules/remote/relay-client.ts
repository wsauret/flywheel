import { Effect, Layer } from "effect"
import { Socket } from "effect/socket"

import type { ForgetProjectOutcome } from "../../runtime/account-attach.js"
import { reconnectBackoffMs } from "../../runtime/reconnect-backoff.js"
import { attachDeviceChannel, RelayRefusal, watchPresence, type PresenceWatch } from "./relay-channel.js"
import type { MachinePicker, MachinePickerSnapshot, ProjectControl, RemoteCreation, RemotePairing, RemoteRuntimeSummary, RemoteStart } from "./machine-picker.js"
import { parseRepository } from "../../git/repository-reference.js"
import { connectAccountFeed, consumeProjectOffer, controlProject, discoverReleasedProjects, forgetProject, offerProject, setProjectColor, ProjectControlFailure, type ProjectAction, type ProjectState, isMachinePlacement, requestProjectCreation, resolveLegacyPlacement } from "./project-creation.js"
import { deviceIdentity, type DeviceStore, type PairedRuntime, type RemoteSelection } from "./relay-device.js"
import { pairDevice } from "./relay-pairing.js"
import { fromBase64Url, RELAY_PROJECT_START_TIMEOUT_MS, type Placement } from "./relay-protocol.js"
import { sealedSocket } from "./sealed-socket.js"

/** The device side of remote access, shared by every client that reaches a
 *  runtime through the relay: the live state behind the machine and project
 *  picker, and the `Socket` layer that reaches the chosen project. The
 *  picker's shapes and the states a client draws from them are
 *  `machine-picker.ts`.
 *
 *  It watches presence for every paired machine over one relay socket each,
 *  pairs from a code by running the sealed pairing exchange, asks a machine
 *  to create a project from a repository (`project-creation.ts`), and hands the
 *  client a socket layer whose every acquisition attaches to whichever
 *  placement is selected at that moment once presence lists it, waking it
 *  when it is asleep, and seals the channel to the machine's recorded key.
 *  The client sees a `Socket`; the relay sees ciphertext and the ids the
 *  machine announced, never an id a device kept from before.
 *
 *  It holds no device storage. The host supplies the device key, the paired
 *  machines, and the last selection through `DeviceStore` (`relay-device.ts`)
 *  and keeps the bytes where its platform keeps them. The relay client lives
 *  as long as the host that made it: the phone page, or the terminal process
 *  that closes it as it exits.
 *
 *  Bun-free and DOM-free apart from `WebSocket`, WebCrypto, and timers, which
 *  every host has. */

const PRESENCE_MAX_ATTEMPT = 8
const TRANSFER_VERSION = 135

export interface RelayClient extends MachinePicker {
  /** Ends on revocation, forgetting or replacement, even between connections.
   *  An unknown machine has no pairing. */
  pairingLifetime(runtimeId: string): AbortSignal | undefined
  /** Streams one paired machine's account list until aborted. Disconnects
   *  reject; only confirmed pairing loss calls onRevoked. */
  connectAccountFeed(runtimeId: string, onData: (chunk: Uint8Array) => void, signal: AbortSignal, onRevoked?: () => void): Promise<void>
  /** Removes an unused placement from the list, without opening it. Rejects
   *  if the machine cannot confirm the outcome. */
  forgetProject(runtimeId: string, placementId: string): Promise<ForgetProjectOutcome>
  /** Saves a preset without waking the project. Rejects if the machine cannot confirm it. */
  setProjectColor(runtimeId: string, placementId: string, slot: number): Promise<void>
  /** A deliberate picker open, before selection. Rejects with the machine's
   *  reason. Older machines wake on attach instead. Never call on redial. */
  openProject(selection: RemoteSelection): Promise<void>
  /** Requests, cancels or checks a release without selecting the project.
   *  The picker publishes progress and the confirmed outcome or a failure. */
  releaseProject(selection: RemoteSelection, action: Exclude<ProjectAction, "open">): Promise<void>
  /** Reads a live Machines row without changing selection or showing progress.
   *  A missing reply leaves the row unchanged. */
  refreshRelease(selection: RemoteSelection): Promise<void>
  /** Refreshes the machine's released rows without creating an offer or waking a project. */
  refreshTransfers(runtimeId: string): Promise<void>
  /** Opens a released row in its separately paired destination. Returns the new
   *  placement without selecting it. Rejects with the reason shown on the row. */
  openInOtherLane(selection: RemoteSelection): Promise<RemoteSelection>
  /** Attaches to the selected placement on every acquisition. */
  readonly socket: Layer.Layer<Socket.Socket>
  /** Called when the person chooses again, so the host can bring its client
   *  to the choice. `placementChanged` is false when they chose the placement
   *  they already had, which asks the client to make sure it is connected to
   *  the same project, and true when the client must leave the project it
   *  shows. The first choice calls nothing: no project is on screen yet. */
  onSelectionChange(listener: (placementChanged: boolean) => void): () => void
  /** Ends the client: it stops watching every machine, fails an attach that
   *  waits for a placement to start, and dials nothing again. A host whose
   *  client outlives no process, such as the terminal, calls it as it exits. */
  close(): void
}

export interface RelayClientOptions {
  /** Moves what the host keeps under a project's selection, such as a draft
   *  kept across a page reload, from the id a release before 2026-11-25 gave
   *  the project to its current id. The client calls it once per conversion,
   *  before it stores the new selection; the old state can be absent. A
   *  failure leaves that state behind, and the conversion goes on. Goes with
   *  `resolveLegacyPlacement`. Compatibility: last written by v0.1.4. */
  readonly moveSelectionState?: (from: RemoteSelection, to: RemoteSelection) => Promise<void>
}

/** One question to a machine about an earlier placement id, and its retry. */
interface EarlierIdQuestion {
  readonly selection: RemoteSelection
  retry: ReturnType<typeof setTimeout> | undefined
}

interface RuntimeState {
  readonly lifetime: AbortController
  discovery?: { again: boolean }
  readonly controls: Map<string, ProjectControl & { readonly reason?: ProjectControlFailure["reason"] }>
  readonly checks: Map<string, { timer?: ReturnType<typeof setTimeout> }>
  paired: PairedRuntime
  placements: readonly Placement[]
  presence: RemoteRuntimeSummary["presence"]
  watch: PresenceWatch | undefined
  attempt: number
  retry: ReturnType<typeof setTimeout> | undefined
}

function subscribe<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export async function createRelayClient(store: DeviceStore, { moveSelectionState }: RelayClientOptions = {}): Promise<RelayClient> {
  const identity = deviceIdentity(store.device)
  const runtimes = new Map<string, RuntimeState>()
  let selected: RemoteSelection | undefined = await store.selection()
  let selectionLifetime = new AbortController()
  let pairing: RemotePairing = { status: "idle" }
  let start: RemoteStart | undefined
  let creation: RemoteCreation | undefined
  let closed = false
  // Attach attempts parked on a placement its machine is starting; presence
  // resolves them the moment the placement reports live, and forgetting the
  // machine rejects them.
  const awaitingLive = new Set<{ readonly selection: RemoteSelection; readonly resolve: () => void; readonly reject: (cause: Error) => void }>()
  // Attach attempts made while nothing is selected park here rather than fail:
  // failing would put the client's connection into backoff, and the person
  // choosing a project a minute later would wait out that backoff for nothing.
  let awaitingSelection: ((selection: RemoteSelection) => void)[] = []
  // Attach attempts parked until presence lists the selected placement, so
  // that no attach names an id the machine does not announce.
  const awaitingListed = new Set<() => void>()
  const selectionSettled = (): Promise<RemoteSelection> => selected ? Promise.resolve(selected) : new Promise((resolve) => { awaitingSelection.push(resolve) })
  const listeners = new Set<(snapshot: MachinePickerSnapshot) => void>()
  const selectionListeners = new Set<(placementChanged: boolean) => void>()
  // The phone's store reads and rewrites the whole machine list in separate
  // transactions, so two writes in flight can lose one: a machine's new name,
  // a new pairing, or a forget. This client makes them one at a time.
  let runtimeWrites: Promise<void> = Promise.resolve()
  const writeRuntimes = (write: () => Promise<void>): Promise<void> => {
    const written = runtimeWrites.then(write)
    runtimeWrites = written.catch(() => {})
    return written
  }

  function snapshot(): MachinePickerSnapshot {
    const controls: ProjectControl[] = []
    const available = new Set([...runtimes.values()].filter((state) => supportsControl(state, TRANSFER_VERSION)).map((state) => state.paired.runtimeId))
    for (const state of runtimes.values()) {
      for (const row of state.controls.values()) {
        if (row.destination && (!available.has(row.destination.runtimeId) || !available.has(row.selection.runtimeId))) {
          const { destination: _offline, ...rest } = row
          controls.push(rest)
        } else controls.push(row)
      }
    }
    return {
      deviceLabel: store.label(),
      runtimes: [...runtimes.values()].map((state) => ({ runtimeId: state.paired.runtimeId, label: state.paired.label, relay: state.paired.relay, placements: state.placements, presence: state.presence })),
      selected,
      pairing,
      ...(controls.length > 0 ? { controls } : {}),
      ...(start === undefined ? {} : { start }),
      ...(creation === undefined ? {} : { creation }),
    }
  }

  function publish(): void {
    const current = snapshot()
    for (const listener of listeners) listener(current)
  }

  const placementOf = ({ runtimeId, placementId }: RemoteSelection) => runtimes.get(runtimeId)?.placements.find((placement) => placement.id === placementId)
  const machinePlacement = (state: RuntimeState) => state.placements.find((placement) => isMachinePlacement(state.paired.runtimeId, placement))
  const supportsControl = (state: RuntimeState, version = 133) => (machinePlacement(state)?.protocolVersion ?? 0) >= version

  function accountAddress(state: RuntimeState) {
    // A saved selection can start its feed before the first presence report.
    const version = machinePlacement(state)?.protocolVersion
    if (version !== undefined && version < 134) throw new Error("The session list needs an updated Flywheel on this machine.")
    return machineAddress(state)
  }

  function requirePairedRuntime(runtimeId: string): RuntimeState {
    const state = runtimes.get(runtimeId)
    if (!state) throw new Error("This device is not paired with that machine.")
    return state
  }

  function machineAddress(state: RuntimeState) {
    const { relay, runtimeId, publicKey } = state.paired
    return { relay, runtimeId, runtimePublicKey: publicKey, device: identity }
  }

  async function refreshTransfers(runtimeId: string): Promise<void> {
    const state = runtimes.get(runtimeId)
    if (closed || !state || !supportsControl(state, TRANSFER_VERSION)) return
    if (state.discovery) {
      state.discovery.again = true
      return
    }
    const pending = { again: false }
    state.discovery = pending
    const before = new Map(state.controls)
    try {
      const reply = await discoverReleasedProjects(machineAddress(state)).catch(() => undefined)
      if (!reply || closed || runtimes.get(runtimeId) !== state || !supportsControl(state, TRANSFER_VERSION)) return
      const released = new Set(reply.released)
      const target = reply.destination
      const peer = target && runtimes.get(target.runtimeId)
      const eligible = new Set(peer && peer !== state ? target?.eligible : [])
      for (const { id, state: presence } of state.placements) {
        if (presence !== "dormant") continue
        const row = state.controls.get(id)
        if (row !== before.get(id) || (row && row.status !== "released" && row.status !== "openFailed")) continue
        const destination = target && released.has(id) && eligible.has(id) ? { runtimeId: target.runtimeId, lane: target.lane } : undefined
        if (row?.status === "openFailed") {
          const { destination: _previous, ...failure } = row
          state.controls.set(id, destination ? { ...failure, destination } : failure)
        } else if (released.has(id)) {
          const same = destination && row?.destination?.runtimeId === destination.runtimeId && row.destination.lane === destination.lane
          state.controls.set(id, {
            selection: { runtimeId, placementId: id }, status: "released",
            ...(destination ? { destination } : {}),
            ...(same && row.message !== undefined ? { message: row.message } : {}),
          })
        } else if (row) state.controls.delete(id)
      }
      publish()
    } finally {
      delete state.discovery
      if (pending.again && runtimes.get(runtimeId) === state) void refreshTransfers(runtimeId)
    }
  }

  async function openInOtherLane(selection: RemoteSelection): Promise<RemoteSelection> {
    const { runtimeId, placementId } = selection
    const state = runtimes.get(runtimeId)
    const row = state?.controls.get(placementId)
    const target = row?.destination
    if (closed || !state || (row?.status !== "released" && row?.status !== "openFailed") || !target) throw new Error("Check the released project in Machines again.")
    const current: ProjectControl = { selection, status: "open", destination: target }
    state.controls.set(placementId, current)
    const settle = (result: ProjectControl) => {
      if (state.controls.get(placementId) !== current) return
      if (placementOf(selection)?.state === "live") state.controls.delete(placementId)
      else state.controls.set(placementId, result)
    }
    publish()
    try {
      const peer = runtimes.get(target.runtimeId)
      const changed = () => closed || runtimes.get(runtimeId) !== state || runtimes.get(target.runtimeId) !== peer
      if (!peer || !supportsControl(state, TRANSFER_VERSION) || !supportsControl(peer, TRANSFER_VERSION) || !placementOf(selection)) throw new Error("Both machines must be online and updated.")
      const offer = await offerProject(machineAddress(state), placementId)
      if (changed() || offer.runtimeId !== target.runtimeId || offer.lane !== target.lane || !supportsControl(peer, TRANSFER_VERSION)) throw new Error("The machine pairing changed.")
      const opened = await consumeProjectOffer(machineAddress(peer), offer.ticket)
      if (changed()) throw new Error("The machine pairing changed.")
      settle({ selection, status: "released" })
      return { runtimeId: target.runtimeId, placementId: opened }
    } catch (cause) {
      settle({ selection, status: "released", destination: target, message: cause instanceof Error ? cause.message : String(cause) })
      throw cause
    } finally {
      publish()
    }
  }

  // Pairings share no project id. Expire other machines' lane conflicts,
  // not their other errors.
  function clearLaneConflicts(owner: RuntimeState): void {
    for (const state of runtimes.values()) {
      if (state === owner) continue
      for (const [id, row] of state.controls) {
        if (row.status === "openFailed" && row.reason === "held") state.controls.delete(id)
      }
    }
  }

  function showResult(state: RuntimeState, selection: RemoteSelection, result: ProjectState): void {
    const id = selection.placementId
    if (result === "waiting" || result === "released") {
      if (result === state.controls.get(id)?.status) return
      state.controls.set(id, { selection, status: result })
      if (result === "released") clearLaneConflicts(state)
    } else if (!state.controls.delete(id)) return
    publish()
    if (result === "released") void refreshTransfers(selection.runtimeId)
  }

  function stopWatching(state: RuntimeState): void {
    state.lifetime.abort()
    state.watch?.close()
    clearTimeout(state.retry)
    for (const check of state.checks.values()) clearTimeout(check.timer)
    state.checks.clear()
  }

  // A failed write or a cancellation on another device leaves presence live.
  // Keep one check per waiting row, including while a reply is outstanding.
  function follow(state: RuntimeState, selection: RemoteSelection): void {
    const id = selection.placementId
    if (closed || state.checks.has(id) || state.controls.get(id)?.status !== "waiting") return
    state.checks.set(id, { timer: setTimeout(() => { void refreshRelease(selection) }, 5_000) })
  }

  async function refreshRelease(selection: RemoteSelection): Promise<void> {
    const { runtimeId, placementId } = selection
    const state = runtimes.get(runtimeId)
    if (!state || closed) return
    const pending = state.checks.get(placementId)
    if (pending && pending.timer === undefined) return
    const previous = state.controls.get(placementId)
    if (previous && previous.status !== "waiting") return
    clearTimeout(pending?.timer)
    const check = {}
    state.checks.set(placementId, check)
    try {
      const placement = placementOf(selection)
      if (!placement || (!previous && placement.state !== "live") || !supportsControl(state)) return
      const result = await controlProject(machineAddress(state), placementId, "status")
      if (state.checks.get(placementId) === check) showResult(state, selection, result)
    } catch (cause) {
      if (state.checks.get(placementId) !== check || !(cause instanceof ProjectControlFailure)) return
      state.controls.set(placementId, { selection, status: "retry", message: cause.message })
      publish()
    } finally {
      if (state.checks.get(placementId) === check) {
        state.checks.delete(placementId)
        follow(state, selection)
      }
    }
  }

  async function control(selection: RemoteSelection, action: ProjectAction): Promise<void> {
    const { runtimeId, placementId } = selection
    const state = runtimes.get(runtimeId)
    if (closed || !state) {
      if (action === "open") throw new Error("Pair this device with the machine again.")
      return
    }
    const placement = placementOf(selection)
    if (action === "open" && (placement?.state !== "dormant" || !supportsControl(state))) return
    clearTimeout(state.checks.get(placementId)?.timer)
    state.checks.delete(placementId)
    const destination = action === "open" && state.controls.get(placementId)?.destination
    const current = { selection, status: action, ...(destination ? { destination } : {}) }
    state.controls.set(placementId, current)
    publish()
    try {
      if (!placement || isMachinePlacement(runtimeId, placement)) throw new Error("Choose a project this machine still offers.")
      if (!machinePlacement(state)) throw new Error("The machine is not answering. Check its connection and try again.")
      if (!supportsControl(state)) throw new Error("Release needs an updated Flywheel on this machine. Update it and try again.")
      const result = await controlProject(machineAddress(state), placementId, action)
      if (closed || runtimes.get(runtimeId) !== state) throw new Error("The machine pairing changed.")
      if (state.controls.get(placementId) !== current) return
      if (result === "closed" && action === "request") throw new Error("The project already closed. Check its status before opening it elsewhere.")
      showResult(state, selection, result)
      if (result === "waiting" && placementOf(selection)?.state === "dormant") void refreshRelease(selection)
      else follow(state, selection)
    } catch (cause) {
      if (state.controls.get(placementId) === current) {
        const message = cause instanceof Error ? cause.message : String(cause)
        const status = action === "open" ? "openFailed" : action === "status" && cause instanceof ProjectControlFailure ? "retry" : "failed"
        const reason = cause instanceof ProjectControlFailure ? cause.reason : undefined
        state.controls.set(placementId, { ...current, status, message, ...(reason === undefined ? {} : { reason }) })
        publish()
      }
      if (action === "open") throw cause
    }
  }

  /** Resolves once the selected placement reports live. After the start
   *  window it rejects, and the placement's row says Flywheel could not open
   *  it (PI-REMOTE-009). */
  function whenLive(selection: RemoteSelection, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (placementOf(selection)?.state === "live") return Promise.resolve()
    return new Promise((resolve, reject) => {
      const settle = (outcome: () => void) => { clearTimeout(timer); signal.removeEventListener("abort", abort); awaitingLive.delete(waiter); outcome() }
      const waiter = { selection, resolve: () => settle(resolve), reject: (cause: Error) => settle(() => reject(cause)) }
      const abort = () => waiter.reject(new Error("the selected project changed"))
      const timer = setTimeout(() => {
        if (start?.selection === selection) {
          start = { selection, status: "failed" }
          publish()
        }
        waiter.reject(new Error("The machine did not start Flywheel in time."))
      }, RELAY_PROJECT_START_TIMEOUT_MS)
      awaitingLive.add(waiter)
      signal.addEventListener("abort", abort, { once: true })
    })
  }

  /** Keeps one presence socket open per machine, retrying on the client's
   *  backoff. A machine that is asleep shows as asleep; the relay says so by
   *  listing no placements, and a relay that is down says so by refusing. */
  function watch(state: RuntimeState): void {
    state.watch?.close()
    state.presence = state.attempt === 0 ? "watching" : state.presence
    publish()
    state.watch = watchPresence(state.paired.relay, state.paired.runtimeId, identity, (placements) => {
      state.attempt = 0
      const before = state.placements
      state.placements = placements
      for (const [id, { status, selection }] of state.controls) {
        const placement = placementOf(selection)
        if (status === "waiting" && placement?.state === "dormant") void refreshRelease(selection)
        if (status === "released" && placement?.state === "live" && !before.some((item) => item.id === id && item.state === "live")) state.controls.delete(id)
      }
      state.presence = placements.length > 0 ? "online" : "offline"
      for (const waiter of awaitingLive) {
        if (waiter.selection.runtimeId === state.paired.runtimeId && placements.some((placement) => placement.id === waiter.selection.placementId && placement.state === "live")) waiter.resolve()
      }
      if (start !== undefined && placementOf(start.selection)?.state === "live") start = undefined
      for (const waiter of awaitingListed) waiter()
      convertSelection()
      // The machine placement carries the machine's current name. The store
      // keeps it for while the machine sleeps; a write that fails only means
      // the next launch shows the earlier name until the machine wakes.
      const named = machinePlacement(state)?.projectLabel
      if (named !== undefined && named !== state.paired.label) {
        const renamed = { ...state.paired, label: named }
        state.paired = renamed
        writeRuntimes(() => store.putRuntime(renamed)).catch(() => {})
      }
      publish()
    }, (reason) => {
      // A lost presence socket says nothing about the machine's availability.
      // Keep its last report while reconnecting; only a relay reply can replace it.
      if (reason !== "closed" && reason !== "error") {
        state.placements = []
        state.presence = "offline"
        publish()
      }
      if (reason === "device_not_paired") {
        state.lifetime.abort(new RelayRefusal(reason))
        return
      }
      if (closed || !runtimes.has(state.paired.runtimeId)) return
      state.retry = setTimeout(() => watch(state), reconnectBackoffMs(state.attempt))
      state.attempt = Math.min(state.attempt + 1, PRESENCE_MAX_ATTEMPT)
    })
  }

  /** Resolves once presence lists `selection`, asleep or open. */
  function whenListed(selection: RemoteSelection, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (placementOf(selection) !== undefined) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const settle = (outcome: () => void) => { signal.removeEventListener("abort", abort); awaitingListed.delete(waiter); outcome() }
      const waiter = () => { if (placementOf(selection) !== undefined) settle(resolve) }
      const abort = () => settle(() => reject(new Error("the selected project changed")))
      awaitingListed.add(waiter)
      signal.addEventListener("abort", abort, { once: true })
    })
  }

  // What each machine answered for an earlier id, and the question asked now.
  // Goes with `resolveLegacyPlacement`. Compatibility: last written by v0.1.4.
  const earlierIds = new Map<string, string | undefined>()
  let asking: EarlierIdQuestion | undefined

  function stopAsking(): void {
    if (asking?.retry !== undefined) clearTimeout(asking.retry)
    asking = undefined
  }

  /** A selection saved before 2026-11-25, or one an earlier notification
   *  names, names its project by an id the machine no longer announces.
   *  While the machine's own placement is online and presence does not list
   *  the selection, this asks the machine, sealed, which project the id
   *  named, and selects that project's current id in place. The relay never
   *  sees the earlier id: the attach waits for presence to list the
   *  selection. A machine that cannot answer is asked again on the client's
   *  backoff; an id it does not know stays selected and unlisted. */
  function convertSelection(attempt = 0): void {
    const current = selected
    if (current === undefined || closed || asking?.selection === current) return
    const state = runtimes.get(current.runtimeId)
    if (!state || placementOf(current) !== undefined || start?.selection === current) return
    if (!machinePlacement(state)) return
    const key = `${current.runtimeId}.${current.placementId}`
    if (earlierIds.has(key)) {
      const placementId = earlierIds.get(key)
      if (placementId !== undefined) void replaceSelection(current, placementId)
      return
    }
    stopAsking()
    const question: EarlierIdQuestion = { selection: current, retry: undefined }
    asking = question
    resolveLegacyPlacement(machineAddress(state), current.placementId).then((placementId) => {
      earlierIds.set(key, placementId)
      if (asking !== question) return
      asking = undefined
      if (placementId !== undefined) void replaceSelection(current, placementId)
    }, () => {
      if (asking !== question || closed) return
      question.retry = setTimeout(() => {
        if (asking !== question) return
        asking = undefined
        convertSelection(Math.min(attempt + 1, PRESENCE_MAX_ATTEMPT))
      }, reconnectBackoffMs(attempt))
    })
  }

  /** Selects `placementId`, the current id of the project `from` named: the
   *  same project, so the host stays on it and only makes sure it is
   *  connected. */
  async function replaceSelection(from: RemoteSelection, placementId: string): Promise<void> {
    const to = { runtimeId: from.runtimeId, placementId }
    await moveSelectionState?.(from, to).catch(() => {})
    if (closed || selected !== from) return
    setSelection(to)
    store.setSelection(to).catch(() => {})
    publish()
    for (const listener of selectionListeners) listener(false)
  }

  function adopt(paired: PairedRuntime): void {
    const existing = runtimes.get(paired.runtimeId)
    if (existing) stopWatching(existing)
    const state: RuntimeState = { paired, lifetime: new AbortController(), controls: new Map(), checks: new Map(), placements: [], presence: "watching", watch: undefined, attempt: 0, retry: undefined }
    runtimes.set(paired.runtimeId, state)
    watch(state)
  }

  for (const paired of await store.runtimes()) adopt(paired)

  function setSelection(selection: RemoteSelection | undefined): void {
    selectionLifetime.abort()
    selectionLifetime = new AbortController()
    selected = selection
  }

  /** Makes `selection` the chosen project. Choosing again is asking again: a
   *  start that failed is retried on the next attach, which the client makes
   *  at once because its lane is down. `starting` marks a project its machine
   *  is already opening. */
  function choose(selection: RemoteSelection, starting: "starting" | undefined): void {
    const previous = selected
    setSelection(selection)
    start = starting === undefined ? undefined : { selection, status: starting }
    // The choice holds for this page whether or not the store keeps it; a
    // write that fails only means the next launch opens on the picker.
    store.setSelection(selection).catch(() => {})
    publish()
    const waiting = awaitingSelection
    awaitingSelection = []
    for (const resolve of waiting) resolve(selection)
    if (previous !== undefined) {
      const placementChanged = previous.runtimeId !== selection.runtimeId || previous.placementId !== selection.placementId
      for (const listener of selectionListeners) listener(placementChanged)
    }
    convertSelection()
  }

  /** Attaches to a placement. A dormant one answers `runtime_starting` while
   *  its machine starts a runtime; the attach then waits for presence to report
   *  the placement live and attaches to the runtime, so the person chooses
   *  once. `runtime_unavailable` is the machine saying it could not start one.
   *  A placement this device already knows is starting, such as a project its
   *  machine just created and opened, is waited for before the attach, since
   *  presence may not list it yet. Any other placement is waited for until
   *  presence lists it. */
  async function attach(state: RuntimeState, current: RemoteSelection) {
    const signal = selectionLifetime.signal
    if (closed || selected !== current) throw new Error("the selected project changed")
    if (start?.status === "starting" && start.selection === current) await whenLive(current, signal)
    else await whenListed(current, signal)
    if (start?.selection === current && start.message) throw new Error(start.message)
    try {
      const channel = await attachDeviceChannel(state.paired.relay, current.runtimeId, current.placementId, identity, (wakeSignal) => {
        signal.throwIfAborted()
        start = { selection: current, status: "starting" }
        publish()
        return whenLive(current, AbortSignal.any([signal, wakeSignal]))
      })
      if (start?.selection === current) {
        start = undefined
        publish()
      }
      return channel
    } catch (cause) {
      if (signal.aborted || !(cause instanceof RelayRefusal)) throw cause
      if (cause.reason !== "runtime_starting") {
        for (const waiter of awaitingLive) {
          if (waiter.selection === current) waiter.reject(cause)
        }
      }
      if (cause.reason === "runtime_unavailable") {
        // The machine enforces release on wake. Only a refusal needs a
        // second channel to distinguish a release from an ordinary failure.
        const released = supportsControl(state) && await controlProject(machineAddress(state), current.placementId, "status").catch(() => undefined) === "released"
        signal.throwIfAborted()
        const message = released ? "Released from this lane. Choose Open in Machines to reopen it here." : undefined
        start = { selection: current, status: "failed", ...(message === undefined ? {} : { message }) }
        publish()
        throw new Error(message ?? "The machine could not start Flywheel for this project.", { cause })
      }
      if (cause.reason !== "runtime_starting") throw cause
      if (placementOf(current)?.state !== "live") {
        start = { selection: current, status: "starting" }
        publish()
        await whenLive(current, signal)
      }
      return await attachDeviceChannel(state.paired.relay, current.runtimeId, current.placementId, identity)
    }
  }

  /** Every acquisition attaches to the current selection and seals the channel
   *  to that machine's recorded key. Attaching happens inside the socket's own
   *  run, so a refusal is a socket failure the client's connection retries. */
  const socket = Layer.effect(Socket.Socket)(Effect.gen(function*() {
    const current = yield* Effect.promise(selectionSettled)
    const state = runtimes.get(current.runtimeId)
    const openFailure = (cause: unknown) => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) })
    if (!state) return yield* Socket.fromTransformStream(Effect.fail(openFailure(new Error("the selected machine is no longer paired"))))
    const inner = yield* Socket.fromTransformStream(Effect.tryPromise({
      try: () => attach(state, current),
      catch: openFailure,
    }).pipe(Effect.map((channel) => channel.streams)))
    return sealedSocket(inner, { role: "device", publicKey: store.device.publicKey, sign: identity.sign }, { kind: "paired", publicKey: fromBase64Url(state.paired.publicKey) }).socket
  }))

  return {
    deviceId: store.device.deviceId,
    snapshot,
    onChange: (listener) => subscribe(listeners, listener),
    async pair(text) {
      pairing = { status: "pairing" }
      publish()
      try {
        const paired = await pairDevice(text, { publicKey: store.device.publicKey, sign: identity.sign, label: store.label() })
        await writeRuntimes(() => store.putRuntime(paired))
        adopt(paired)
        pairing = { status: "idle" }
        publish()
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        pairing = { status: "failed", message }
        publish()
        throw new Error(message, { cause })
      }
    },
    async setLabel(label) {
      await store.setLabel(label)
      publish()
    },
    pairingLifetime: runtimeId => runtimes.get(runtimeId)?.lifetime.signal,
    async connectAccountFeed(runtimeId, onData, signal, onRevoked) {
      const state = requirePairedRuntime(runtimeId)
      const lifetime = state.lifetime.signal
      try {
        lifetime.throwIfAborted()
        await connectAccountFeed(accountAddress(state), onData, AbortSignal.any([signal, lifetime]))
      } catch (cause) {
        if (signal.aborted) return
        const reason = lifetime.aborted ? lifetime.reason : cause
        if (reason instanceof RelayRefusal && reason.reason === "device_not_paired") {
          state.lifetime.abort(reason)
          onRevoked?.()
        }
        throw cause
      }
    },
    async forgetProject(runtimeId, placementId) {
      const state = requirePairedRuntime(runtimeId)
      return forgetProject(accountAddress(state), placementId, state.lifetime.signal)
    },
    async setProjectColor(runtimeId, placementId, slot) {
      const state = requirePairedRuntime(runtimeId)
      if (!supportsControl(state, 136)) throw new Error("Project colors need an updated Flywheel on this machine.")
      return setProjectColor(machineAddress(state), placementId, slot, state.lifetime.signal)
    },
    refreshRelease,
    refreshTransfers,
    openInOtherLane,
    openProject: (selection) => control(selection, "open"),
    releaseProject: control,
    select: (selection) => choose(selection, undefined),
    async forget(runtimeId) {
      const state = runtimes.get(runtimeId)
      if (state) stopWatching(state)
      runtimes.delete(runtimeId)
      for (const waiter of awaitingLive) {
        if (waiter.selection.runtimeId === runtimeId) waiter.reject(new Error("the selected machine is no longer paired"))
      }
      if (start?.selection.runtimeId === runtimeId) start = undefined
      if (creation?.runtimeId === runtimeId) creation = undefined
      const leftSelection = selected?.runtimeId === runtimeId
      if (leftSelection) setSelection(undefined)
      await writeRuntimes(() => store.removeRuntime(runtimeId))
      if (leftSelection) await store.setSelection(undefined)
      publish()
      // The client must leave the forgotten machine's project. The next choice
      // is then a first choice again: no project is on screen.
      if (leftSelection) for (const listener of selectionListeners) listener(true)
    },
    async createProject(runtimeId, text, options) {
      const state = requirePairedRuntime(runtimeId)
      if (creation !== undefined && creation.status !== "failed") throw new Error("This device is already creating a project. Wait for it to open.")
      const repository = text.trim()
      const fail = (cause: unknown): Error => {
        const message = cause instanceof Error ? cause.message : String(cause)
        // A machine forgotten meanwhile, or a closed client, has no row to say it on.
        if (!closed && runtimes.has(runtimeId)) {
          creation = { runtimeId, repository, status: "failed", message }
          publish()
        }
        return new Error(message, { cause })
      }
      try {
        parseRepository(repository)
      } catch (cause) {
        throw fail(cause)
      }
      creation = { runtimeId, repository, status: "cloning" }
      publish()
      let created: Awaited<ReturnType<typeof requestProjectCreation>>
      try {
        created = await requestProjectCreation({
          ...machineAddress(state),
          repository,
          onOpening: (project) => {
            if (creation?.runtimeId !== runtimeId) return
            creation = { runtimeId, repository, status: "opening", projectLabel: project.projectLabel }
            publish()
          },
        })
      } catch (cause) {
        throw fail(cause)
      }
      const project = { runtimeId, placementId: created.placementId }
      if (closed || !runtimes.has(runtimeId)) return project
      creation = undefined
      publish()
      // A clone can take minutes. A project the person has on screen, or one
      // they chose meanwhile, stays as they left it, and the new project
      // shows in the list like any project the machine opened. With nothing
      // chosen, or with a host that has no project on screen, the person
      // waits for this project: it is starting until presence reports it
      // open, and then the client attaches.
      if (selected === undefined || options?.choose === true) choose(project, "starting")
      return project
    },
    socket,
    close() {
      closed = true
      stopAsking()
      selectionLifetime.abort()
      creation = undefined
      for (const state of runtimes.values()) stopWatching(state)
      for (const waiter of awaitingLive) waiter.reject(new Error("the relay client is closed"))
    },
    onSelectionChange: (listener) => subscribe(selectionListeners, listener),
  }
}
