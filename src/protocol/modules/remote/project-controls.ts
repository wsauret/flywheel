import type { ProjectControl, RemoteRuntimeSummary } from "./machine-picker.js"
import { consumeProjectOffer, controlProject, discoverReleasedProjects, offerProject, ProjectControlFailure, type ProjectAction, type ProjectState, isMachinePlacement } from "./project-creation.js"
import type { DeviceIdentity, RelayRefusal } from "./relay-channel.js"
import type { PairedRuntime, RemoteSelection } from "./relay-device.js"
import type { Placement } from "./relay-protocol.js"

const TRANSFER_VERSION = 135
const STOP_TRACKING_VERSION = 137

export interface ControlledMachine {
  discovery?: { again: boolean }
  readonly controls: Map<string, ProjectControl & { readonly reason?: ProjectControlFailure["reason"] }>
  readonly checks: Map<string, { timer?: ReturnType<typeof setTimeout> }>
  paired: PairedRuntime
  placements: readonly Placement[]
  presence: RemoteRuntimeSummary["presence"]
}

/** Keep project actions on the paired machine, independent of which project
 *  the host shows. Only confirmed removal can invalidate the selection. */
export function createProjectControls({ runtimes, identity, isClosed, publish, untracked, unpaired }: {
  readonly runtimes: ReadonlyMap<string, ControlledMachine>
  readonly identity: DeviceIdentity
  readonly isClosed: () => boolean
  readonly publish: () => void
  readonly untracked: (selection: RemoteSelection) => void
  /** Called when a machine refuses a request because it unpaired this device. */
  readonly unpaired: (state: ControlledMachine, refusal: RelayRefusal) => void
}) {
  function placementOf(selection: RemoteSelection): Placement | undefined {
    return runtimes.get(selection.runtimeId)?.placements.find((placement) => placement.id === selection.placementId)
  }

  function machinePlacement(state: ControlledMachine) {
    return state.placements.find((placement) => isMachinePlacement(state.paired.runtimeId, placement))
  }

  function supportsControl(state: ControlledMachine, version = 133): boolean {
    return (machinePlacement(state)?.protocolVersion ?? 0) >= version
  }

  function machineAddress(state: ControlledMachine) {
    const { relay, runtimeId, publicKey } = state.paired
    return { relay, runtimeId, runtimePublicKey: publicKey, device: identity, onUnpaired: (refusal: RelayRefusal) => unpaired(state, refusal) }
  }

  async function refreshTransfers(runtimeId: string): Promise<void> {
    const state = runtimes.get(runtimeId)
    if (isClosed() || !state || !supportsControl(state, TRANSFER_VERSION)) return
    if (state.discovery) {
      state.discovery.again = true
      return
    }
    const pending = { again: false }
    state.discovery = pending
    const before = new Map(state.controls)
    try {
      const reply = await discoverReleasedProjects(machineAddress(state)).catch(() => undefined)
      if (!reply || isClosed() || runtimes.get(runtimeId) !== state || !supportsControl(state, TRANSFER_VERSION)) return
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
    if (isClosed() || !state || (row?.status !== "released" && row?.status !== "openFailed") || !target) throw new Error("Check the released project in Machines again.")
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
      const changed = () => isClosed() || runtimes.get(runtimeId) !== state || runtimes.get(target.runtimeId) !== peer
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
  function clearLaneConflicts(owner: ControlledMachine): void {
    for (const state of runtimes.values()) {
      if (state === owner) continue
      for (const [id, row] of state.controls) {
        if (row.status === "openFailed" && row.reason === "held") state.controls.delete(id)
      }
    }
  }

  function showResult(state: ControlledMachine, selection: RemoteSelection, result: ProjectState): void {
    const id = selection.placementId
    if (result === "untracked") {
      state.controls.delete(id)
      state.placements = state.placements.filter((item) => item.id !== id)
      clearLaneConflicts(state)
      untracked(selection)
      return
    }
    if (result === "waiting" || result === "removing" || result === "released") {
      const previous = state.controls.get(id)
      const status = result === "removing" ? "waiting" : result
      const stopTracking = result === "removing" || (result === "waiting" && previous?.status === "request" && previous.stopTracking === true)
      if (status === previous?.status && (previous.stopTracking === true) === stopTracking) return
      state.controls.set(id, { selection, status, ...(stopTracking ? { stopTracking: true } : {}) })
      if (result === "released") clearLaneConflicts(state)
    } else if (!state.controls.delete(id)) return
    publish()
    if (result === "released") void refreshTransfers(selection.runtimeId)
  }

  // A lost removal reply can leave no row to check by hand. A presence
  // gap alone cannot prove removal: live and dormant channels hand off.
  function needsCheck(row: ProjectControl | undefined): boolean {
    return row?.status === "waiting" || (row?.status === "failed" && row.stopTracking === true && !placementOf(row.selection))
  }

  /** A reload loses the pending action, but not the device's selection. */
  async function confirmMissing(state: ControlledMachine, selection: RemoteSelection, signal: AbortSignal): Promise<void> {
    if (!supportsControl(state, STOP_TRACKING_VERSION) || placementOf(selection)) return
    const row = state.controls.get(selection.placementId)
    if (row?.stopTracking && needsCheck(row)) return // Already followed by refreshRelease.
    const result = await controlProject(machineAddress(state), selection.placementId, "status", "confirm").catch(() => undefined)
    if (result === "untracked" && !signal.aborted && runtimes.get(selection.runtimeId) === state && !placementOf(selection)) {
      showResult(state, selection, result)
    }
  }

  // A failed write or a cancellation on another device leaves presence live.
  // Keep one check per waiting row, including while a reply is outstanding.
  function follow(state: ControlledMachine, selection: RemoteSelection): void {
    const id = selection.placementId
    if (isClosed() || state.checks.has(id) || !needsCheck(state.controls.get(id))) return
    state.checks.set(id, { timer: setTimeout(() => { void refreshRelease(selection) }, 5_000) })
  }

  async function refreshRelease(selection: RemoteSelection): Promise<void> {
    const { runtimeId, placementId } = selection
    const state = runtimes.get(runtimeId)
    if (!state || isClosed()) return
    const pending = state.checks.get(placementId)
    if (pending && pending.timer === undefined) return
    const previous = state.controls.get(placementId)
    clearTimeout(pending?.timer)
    if (previous && !needsCheck(previous)) {
      state.checks.delete(placementId)
      return
    }
    const check = {}
    state.checks.set(placementId, check)
    try {
      const placement = placementOf(selection)
      if (!previous?.stopTracking && (!placement || (!previous && placement.state !== "live"))) return
      if (!supportsControl(state, previous?.stopTracking ? STOP_TRACKING_VERSION : undefined)) return
      const removal = previous?.stopTracking ? "confirm" : supportsControl(state, STOP_TRACKING_VERSION) ? "discover" : undefined
      const result = await controlProject(machineAddress(state), placementId, "status", removal)
      if (state.checks.get(placementId) === check) showResult(state, selection, result)
    } catch (cause) {
      if (state.checks.get(placementId) !== check || !(cause instanceof ProjectControlFailure)) return
      state.controls.set(placementId, { selection, status: "retry", message: cause.message, ...(previous?.stopTracking || cause.reason === "removing" ? { stopTracking: true } : {}) })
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
    if (isClosed() || !state) {
      if (action === "open") throw new Error("Pair this device with the machine again.")
      return
    }
    const placement = placementOf(selection)
    if (action === "open" && !placement) throw new Error("Choose a project this machine still offers.")
    if (action === "open" && (placement?.state !== "dormant" || !supportsControl(state))) return
    clearTimeout(state.checks.get(placementId)?.timer)
    state.checks.delete(placementId)
    const previous = state.controls.get(placementId)
    const destination = action === "open" && previous?.destination
    const checkingRemoval = action === "status" || action === "cancel" ? previous?.stopTracking : undefined
    const current: ProjectControl = {
      selection, status: action === "stopTracking" ? "request" : action,
      ...(action === "stopTracking" || checkingRemoval ? { stopTracking: true } : {}),
      ...(destination ? { destination } : {}),
    }
    state.controls.set(placementId, current)
    publish()
    try {
      if (!checkingRemoval && (!placement || isMachinePlacement(runtimeId, placement))) throw new Error("Choose a project this machine still offers.")
      if (!machinePlacement(state)) throw new Error("The machine is not answering. Check its connection and try again.")
      if (!supportsControl(state)) throw new Error("Release needs an updated Flywheel on this machine. Update it and try again.")
      if (current.stopTracking && !supportsControl(state, STOP_TRACKING_VERSION)) throw new Error("Stop tracking needs an updated Flywheel on this machine.")
      const removal = checkingRemoval ? "confirm" : action === "status" && supportsControl(state, STOP_TRACKING_VERSION) ? "discover" : undefined
      const result = await controlProject(machineAddress(state), placementId, action, removal)
      if (isClosed() || runtimes.get(runtimeId) !== state) throw new Error("The machine pairing changed.")
      if (state.controls.get(placementId) !== current) return
      if (result === "closed" && action === "request") throw new Error("The project already closed. Check its status before opening it elsewhere.")
      showResult(state, selection, result)
      if ((result === "waiting" || result === "removing") && placementOf(selection)?.state !== "live") void refreshRelease(selection)
      else follow(state, selection)
    } catch (cause) {
      if (state.controls.get(placementId) === current) {
        const message = cause instanceof Error ? cause.message : String(cause)
        const status = action === "open" ? "openFailed" : action === "status" && cause instanceof ProjectControlFailure ? "retry" : "failed"
        const reason = cause instanceof ProjectControlFailure ? cause.reason : undefined
        state.controls.set(placementId, { ...current, status, message, ...(reason === "removing" ? { stopTracking: true } : reason ? { reason } : {}) })
        publish()
        follow(state, selection)
      }
      if (action === "open") throw cause
    }
  }

  function updatePlacements(state: ControlledMachine, placements: readonly Placement[]): void {
    const before = state.placements
    state.placements = placements
    for (const [id, row] of state.controls) {
      const { status, selection } = row
      const placement = placementOf(selection)
      if (needsCheck(row) && placement?.state !== "live") void refreshRelease(selection)
      if (status === "released" && placement?.state === "live" && !before.some((item) => item.id === id && item.state === "live")) state.controls.delete(id)
    }
  }

  function snapshot() {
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
      ...(controls.length > 0 ? { controls } : {}),
      runtimes: [...runtimes.values()].map((state): RemoteRuntimeSummary => ({
        runtimeId: state.paired.runtimeId, label: state.paired.label, relay: state.paired.relay,
        placements: state.placements, presence: state.presence,
        ...(supportsControl(state, STOP_TRACKING_VERSION) ? { stopTracking: true } : {}),
      })),
    }
  }

  return {
    machineAddress, placementOf, supportsControl, machinePlacement, snapshot, updatePlacements, confirmMissing,
    actions: {
      refreshRelease,
      refreshTransfers,
      openInOtherLane,
      openProject: (selection: RemoteSelection) => control(selection, "open"),
      releaseProject: control,
    },
  }
}
