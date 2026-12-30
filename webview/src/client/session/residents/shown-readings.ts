import { hold, IDLE, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { PanelEffortOption, PanelSeat, PanelSettings, WorkspaceReading } from "../../session-settings.js"
import type { SeatReading } from "./session-seat.js"
import type { AuthMonitor } from "../workspace/auth-monitor.js"

/** What the page draws of the chat that is shown, or of the defaults with none. Each value keeps the last chat's until
 *  the shown chat's own answers (ARCH-PROTOCOL-086): draw it with `shownOf`, and act on `currentOf`. */
export interface ShownReadings {
  /** The auth snapshot: accounts, the profile, paid-use consent, the settlement of the last login, and the position
   *  that a consent write must echo. */
  readonly authStatus: Held<RuntimeAuthStatusSnapshotResult>
  /** The settings rows: the workspace's settings with those of the profile in `authStatus`. */
  readonly panelSettings: Held<PanelSettings>
  /** The seat in use: the running agent's while an agent of a workflow runs, otherwise the chat's. */
  readonly seat: Held<PanelSeat>
  /** The effort stops of the model in `seat`. Another model of the same seat is another scope. */
  readonly seatEfforts: Held<readonly PanelEffortOption[]>
}

/** Applies the one rule to the readings that the page's residents keep, when they are read. It keeps no value of its
 *  own beside the one on screen. */
export function createShownReadings(deps: {
  /** The shown session, or undefined for the defaults. */
  readonly sessionId: () => string | undefined
  readonly auth: () => Pick<AuthMonitor, "reading">
  readonly seat: () => Pick<SeatReading, "seat" | "efforts">
  readonly workspace: () => Reading<WorkspaceReading>
}): ShownReadings {
  const auth = heldReading<RuntimeAuthStatusSnapshotResult>()
  const seat = heldReading<PanelSeat>()
  const efforts = heldReading<readonly PanelEffortOption[]>()
  const scope = () => { const id = deps.sessionId(); return id === undefined ? "defaults" : `session:${id}` }
  const authStatus = () => auth(scope(), deps.auth().reading)

  // The rows keep their identity until a source changes.
  let settings: { readonly workspace: Reading<WorkspaceReading>; readonly value: WorkspaceReading; readonly from: Held<RuntimeAuthStatusSnapshotResult>; readonly held: Held<PanelSettings> } | undefined
  function panelSettings(): Held<PanelSettings> {
    const workspace = deps.workspace()
    const from = authStatus()
    // Nothing shows without the workspace's settings, so their failure shows at once, also while the profile is read.
    if (workspace.kind === "failed") return hold(IDLE, scope(), workspace)
    if (from.kind !== "ready") return from
    if (workspace.kind !== "ready") return hold(IDLE, scope(), workspace)
    if (settings?.workspace === workspace && settings.from === from) return settings.held
    const { profile } = from.value.auth
    const last = settings?.value === workspace.value && settings.held.kind === "ready" ? settings.held.value : undefined
    const kept = last?.profileId === profile.id && last.profile.displayName === profile.displayName && last.profile.count === profile.availableProfiles.length
    const { forProfile, ...shared } = workspace.value
    settings = { workspace, value: workspace.value, from, held: { ...from, newer: from.newer ?? workspace.newer, value: kept ? last : { ...shared, ...forProfile(profile) } } }
    return settings.held
  }

  return {
    get authStatus() { return authStatus() },
    get panelSettings() { return panelSettings() },
    get seat() { return seat(scope(), deps.seat().seat) },
    get seatEfforts() {
      const { model, reading } = deps.seat().efforts
      return efforts(`${scope()}/${model ?? ""}`, reading)
    },
  }
}

/** The one value on screen, which each read brings up to date by the rule. */
function heldReading<Value>(): (scope: string, reading: Reading<Value>) => Held<Value> {
  let shown: Held<Value> = IDLE
  return (scope, reading) => { shown = hold(shown, scope, reading); return shown }
}
