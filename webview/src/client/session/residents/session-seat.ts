import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createReadRetry } from "../../../../../src/protocol/client/runtime/background-reads.js"
import { READING, type Reading, type Unanswered } from "../../../../../src/protocol/runtime/reading.js"
import { failedReading } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import type { ModelSelectionSlot } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeRoleAssignmentEntry } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { panelSeat, readEffortStops, readServingEntry, type PanelEffortOption, type PanelSeat } from "../../session-settings.js"
import type { HeldRoles } from "./session-roles.js"

/** The effort stops of one model, which are another model's when `model` changes. */
interface EffortStopsReading {
  /** Undefined until the seat's model is known. */
  readonly model: string | undefined
  readonly reading: Reading<readonly PanelEffortOption[]>
}

/** One seat's readings: the seat in use for one session, or for the defaults
 *  with no session open, and the effort stops that its model offers.
 *
 *  Session readings follow the runtime roles cursor. Effort options and
 *  defaults are read when shown; hidden sessions do not read. */
export interface SeatReading {
  /** The seat, which a session's roles state at once. A seat without a model is a ready one that no model serves. */
  readonly seat: Reading<PanelSeat>
  /** The stops are read after the seat, so they never hold back the seat's name and target. */
  readonly efforts: EffortStopsReading
  /** Reads the seat now, as for Retry or after a write. A newer read supersedes one that runs. A reading that failed
   *  says that it is read again, and roles that failed are read again with it. */
  refresh(): Promise<void>
  /** Says the seat may have changed: a shown seat reads at once, a hidden one
   *  when `show` runs. */
  invalidate(): void
  /** Marks the seat as shown or hidden. A seat shown that was never read, or
   *  that changed while hidden, reads. */
  show(shown: boolean): void
  dispose(): void
}

export function createSeatReading(deps: {
  readonly connection: Pick<RuntimeConnection, "query">
  readonly sessionId: string | undefined
  /** The seat of a session whose roles name none, and of the defaults. */
  readonly slot: () => ModelSelectionSlot
  readonly roles?: Pick<HeldRoles, "get" | "subscribe">
  readonly changed: () => void
}): SeatReading {
  let seat: Reading<PanelSeat> = READING
  let efforts: EffortStopsReading = { model: undefined, reading: READING }
  /** The read of the session's roles that runs or failed, which the seat states as its own. */
  let rolesNewer: Unanswered | undefined
  let shown = false
  let stale = true
  let generation = 0
  let disposed = false
  let unsubscribe: (() => void) | undefined
  const retry = createReadRetry(deps.connection, "seat", () => { if (shown) void load() })

  /** Publishes the seat, and says that the stops of its model are being read. */
  function serve(slot: ModelSelectionSlot, entry: RuntimeRoleAssignmentEntry | undefined): void {
    seat = { kind: "ready", value: panelSeat(deps.sessionId, slot, entry), newer: rolesNewer }
    // A model's stops stay while they are read again, so an effort edit or an unrelated roles patch never drops the slider.
    const kept = efforts.model === entry?.model ? beside(efforts.reading, READING) : READING
    efforts = { model: entry?.model, reading: entry === undefined ? { kind: "ready", value: [], newer: rolesNewer } : kept }
    deps.changed()
  }

  /** Publishes what the newest attempt at the seat says. The stops say it too, because they are read after the seat. */
  function state(newer: Unanswered): void {
    seat = beside(seat, newer)
    efforts = { ...efforts, reading: beside(efforts.reading, newer) }
    deps.changed()
  }

  async function load(): Promise<void> {
    const request = ++generation
    const superseded = () => disposed || request !== generation
    let served = false
    stale = false
    try {
      const roles = deps.sessionId === undefined ? undefined : deps.roles?.get(deps.sessionId)
      // The roles cursor answers for a session, and its subscription runs this again.
      if (deps.roles !== undefined && roles === undefined) return
      const slot = roles?.serving?.slot ?? deps.slot()
      const entry = roles === undefined ? await readServingEntry(deps.connection, deps.sessionId, slot) : roles.serving?.selection
      if (superseded()) return
      serve(slot, entry)
      served = true
      if (entry !== undefined) {
        const stops = await readEffortStops(deps.connection, deps.sessionId, slot, entry.model)
        if (superseded()) return
        efforts = { model: entry.model, reading: { kind: "ready", value: stops, newer: rolesNewer } }
        deps.changed()
      }
      retry.succeeded()
    } catch (cause) {
      if (superseded()) return
      stale = true
      const newer = failedReading(cause)
      if (served) {
        efforts = { ...efforts, reading: beside(efforts.reading, newer) }
        deps.changed()
      } else state(newer)
      if (shown) retry.failed(cause)
    }
  }

  /** Follows the session's roles. A new subscription also reads roles whose last read failed. */
  function follow(roles: Pick<HeldRoles, "subscribe">, sessionId: string): void {
    const release = unsubscribe
    unsubscribe = roles.subscribe(sessionId, (_view, newer) => {
      rolesNewer = newer
      stale = true
      if (newer !== undefined && newer.kind !== "reading") state(newer)
      else if (shown) void load()
    })
    release?.()
  }

  async function refresh(): Promise<void> {
    if (failing(seat) || failing(efforts.reading)) state(READING)
    if (deps.roles !== undefined && deps.sessionId !== undefined && rolesNewer !== undefined && rolesNewer.kind !== "reading") follow(deps.roles, deps.sessionId)
    else await load()
  }

  return {
    get seat() { return seat },
    get efforts() { return efforts },
    refresh,
    invalidate() {
      stale = true
      if (shown) void load()
    },
    show(next) {
      if (shown === next) return
      shown = next
      if (shown && unsubscribe === undefined && deps.roles !== undefined && deps.sessionId !== undefined) follow(deps.roles, deps.sessionId)
      if (!shown) retry.succeeded()
      if (shown && stale) void refresh()
    },
    dispose() { disposed = true; unsubscribe?.(); retry.dispose() },
  }
}

/** `reading` with the newest attempt beside its value, or that attempt alone without a value. */
function beside<Value>(reading: Reading<Value>, newer: Unanswered): Reading<Value> {
  return reading.kind === "ready" ? { ...reading, newer } : newer
}

/** Whether the last attempt of `reading` failed on its own. */
function failing(reading: Reading<unknown>): boolean {
  return (reading.kind === "ready" ? reading.newer : reading)?.kind === "failed"
}