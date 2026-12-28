import type { SetupClient } from "../../../../../src/orchestration/modules/remote/cli/machine-pairing.js"
import type { MachinePickerSnapshot, RemoteRuntimeSummary } from "../../../../../src/protocol/modules/remote/machine-picker.js"
import { machinePlacementId } from "../../../../../src/protocol/modules/remote/project-creation.js"
import type { RemoteSelection } from "../../../../../src/protocol/modules/remote/relay-device.js"
import { DEFAULT_RELAY_URL, pairingCodeUrl, pairingRuntimeId, parsePairingCodeUrl, type Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../src/protocol/runtime-liveness.js"

export const RELEASE = { version: "1.2.3", protocolVersion: RUNTIME_PROTOCOL_VERSION }
export const LINK = pairingCodeUrl("https://remote.example.test", { v: 1, relay: DEFAULT_RELAY_URL, publicKey: "A".repeat(43), windowId: "window", secret: "secret", label: "box", expiresAt: 1 })
/** The runtime id that pairing from `LINK` proves: the digest of its key. */
export const MACHINE = await pairingRuntimeId(parsePairingCodeUrl(LINK))

export function placement(id: string, projectLabel: string, version = RELEASE.version): Placement {
  return { id, projectLabel, version, protocolVersion: RUNTIME_PROTOCOL_VERSION, state: "live" }
}

/** The machine `box` as presence shows it once it is awake. */
export function box(options: { readonly version?: string; readonly projects?: readonly Placement[]; readonly runtimeId?: string } = {}): RemoteRuntimeSummary {
  const runtimeId = options.runtimeId ?? MACHINE
  return { runtimeId, label: "box", relay: DEFAULT_RELAY_URL, presence: "online", placements: [placement(machinePlacementId(runtimeId), "box", options.version), ...options.projects ?? []] }
}

/** A relay client paired with `paired`, which pairs `box` from `LINK` and
 *  clones each repository, failing with the reasons `clones` maps it to,
 *  one reason for each attempt, before it succeeds. Pairing fails with
 *  `pairingFailures` first, in the same way. */
export function fakeClient(options: { readonly pairingFailures?: readonly string[]; readonly paired?: readonly RemoteRuntimeSummary[]; readonly machine?: RemoteRuntimeSummary; readonly clones?: ReadonlyMap<string, readonly string[]> } = {}) {
  let runtimes = [...options.paired ?? []]
  const failures = new Map([...options.clones ?? []].map(([repository, reasons]) => [repository, [...reasons]]))
  const pairingFailures = [...options.pairingFailures ?? []]
  let selected: RemoteSelection | undefined
  const listeners = new Set<(snapshot: MachinePickerSnapshot) => void>()
  const snapshot = (): MachinePickerSnapshot => ({ deviceLabel: "laptop", runtimes, selected, pairing: { status: "idle" } })
  const client: SetupClient & { closed: boolean } = {
    deviceId: "laptop-device",
    closed: false,
    snapshot,
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async pair(code) {
      if (code !== LINK) throw new Error("not a Flywheel pairing code")
      const failure = pairingFailures.shift()
      if (failure !== undefined) throw new Error(failure)
      runtimes = [...runtimes.filter(({ runtimeId }) => runtimeId !== MACHINE), options.machine ?? box()]
    },
    async setLabel() {},
    select(selection) { selected = selection },
    async forget() {},
    async createProject(runtimeId, repository) {
      const failure = failures.get(repository)?.shift()
      if (failure !== undefined) throw new Error(failure)
      const created = placement(`placement-${repository.replaceAll("/", "-")}`, repository.split("/").at(-1) ?? repository)
      runtimes = runtimes.map((runtime) => runtime.runtimeId === runtimeId ? { ...runtime, placements: [...runtime.placements, created] } : runtime)
      selected = { runtimeId, placementId: created.id }
      return selected
    },
    close() { client.closed = true },
  }
  return client
}
