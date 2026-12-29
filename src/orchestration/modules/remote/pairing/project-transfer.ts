import { createHash } from "node:crypto"
import { Option, Schema } from "effect"

import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { projectLastAttachedAt } from "../../../../infra/projects/project-listing.js"
import { entryName, type ProjectId } from "../../../../infra/projects/project-records.js"
import type { MachineAnswer, ProjectTransfer, ReleasedProjects } from "../../../../protocol/modules/remote/project-creation.js"
import { fromBase64Url, keyDigest, toBase64Url } from "../../../../protocol/modules/remote/relay-protocol.js"
import type { AccountProjectRegistry } from "../../../app-service/account/account-project-registry.js"
import type { AccountService } from "../../../app-service/account/account-service.js"
import { ServingHolderReleaseError } from "../../../app-service/runtime/project-serving-lane.js"
import type { RemoteIdentity } from "./remote-identity.js"
import { readRemotePairingStore, type PairedDevice } from "../remote-pairing-store.js"

const OFFER_MS = 30_000
const decodeOffer = Schema.decodeUnknownOption(Schema.Struct({
  version: Schema.Literal(1), digest: Schema.String, expires: Schema.Number,
}), { onExcessProperty: "error" })

interface Machine {
  readonly userDataRoot: string
  readonly lane: ServeLane
  readonly registry: AccountProjectRegistry
  readonly projects: AccountService<{ dispose(): Promise<void> }>
}

/** A new pairing of the same device key must not inherit previous offers. */
function pairing(root: string, lane: ServeLane, device: PairedDevice) {
  const { identity, devices } = readRemotePairingStore(root, lane)
  const paired = devices.find((candidate) => candidate.id === device.id && candidate.publicKey === device.publicKey)
  if (paired && identity) return { key: identity.publicKey, at: paired.pairedAt }
  return undefined
}

/** Serves one sealed request. A ticket lives only on the source release row:
 *  reopening deletes it, a later offer replaces it, and only one destination
 *  request can spend it, even when opening then fails. */
export async function transferProject(
  { userDataRoot, lane, registry, projects }: Machine,
  device: PairedDevice,
  runtime: RemoteIdentity,
  request: ProjectTransfer,
  offered: (id: ProjectId) => boolean,
  open: (id: ProjectId) => Promise<MachineAnswer>,
): Promise<MachineAnswer> {
  const peer: ServeLane = lane === "dev" ? "installed" : "dev"
  const source = request.type === "project.consume" ? peer : lane
  const destination = source === "dev" ? "installed" : "dev"
  const refused = {
    type: "project.failed",
    message: `Could not open this project in ${destination === "dev" ? "Dev" : "Installed"}. Check both lists in Machines.`,
  } as const
  const bindings = () => ({ installed: pairing(userDataRoot, "installed", device), dev: pairing(userDataRoot, "dev", device) })
  const paired = bindings()
  const local = paired[lane]
  if (!local || local.key !== toBase64Url(runtime.publicKey) || local.at !== device.pairedAt) return refused
  const other = paired[peer]
  const rows = registry.readProjectReleases(source).filter(({ payload }) => payload.version === 1 && payload.state === "released")
  const placement = (id: ProjectId) => runtime.placementId(registry.entry(id).address.name)
  if (request.type === "project.releases") {
    // A release row precedes close. Use the live slot and announcement, not
    // a status request or a folder check for every recorded project.
    const released: string[] = []
    const eligible: string[] = []
    for (const row of rows) {
      const id = entryName(row.key)
      const slot = projects.project(id)
      if (!offered(id) || (slot && (slot.state !== "failed" || slot.runtime || slot.error instanceof ServingHolderReleaseError))) continue
      const placementId = placement(id)
      released.push(placementId)
      // The peer can withdraw its placement before our registry sees its forget.
      if (other && projectLastAttachedAt(userDataRoot, registry.entry(id), peer) === undefined) eligible.push(placementId)
    }
    const target: ReleasedProjects["destination"] = other && { lane: peer, runtimeId: await keyDigest(fromBase64Url(other.key)), eligible }
    return { type: "project.released", projects: { released, ...(target === undefined ? {} : { destination: target }) } }
  }
  if (!other) return refused
  const stamp = JSON.stringify(paired)
  const available = (id: ProjectId): boolean => {
    registry.reload([id])
    return registry.listedIn(id, source) && !registry.listedIn(id, destination) && JSON.stringify(bindings()) === stamp
  }
  // Persist neither the bearer ticket nor the pairing keys in the release.
  const digest = (ticket: string) => createHash("sha256").update(JSON.stringify([device.publicKey, stamp, ticket])).digest("base64url")
  if (request.type === "project.offer") {
    const row = rows.find(({ key }) => offered(entryName(key)) && placement(entryName(key)) === request.placementId)
    if (!row) return refused
    const id = entryName(row.key)
    const runtimeId = await keyDigest(fromBase64Url(other.key))
    if (await projects.release(id, "status") !== "released" || !available(id) || !offered(id)) return refused
    const project = registry.read(id)
    if (!project || runtime.placementId(project.address.name) !== request.placementId) return refused
    const ticket = crypto.randomUUID()
    const offer = { version: 1, digest: digest(ticket), expires: Date.now() + OFFER_MS }
    if (!await registry.swapProjectRelease(source, row, { ...row.payload, offer })) return refused
    return { type: "project.offered", offer: { lane: peer, runtimeId, ticket } }
  }
  const hash = digest(request.ticket)
  for (const row of rows) {
    const { offer, ...released } = row.payload
    const decoded = decodeOffer(offer)
    if (Option.isNone(decoded) || decoded.value.digest !== hash) continue
    const id = entryName(row.key)
    if (!await registry.swapProjectRelease(source, row, released) || !available(id) || decoded.value.expires <= Date.now()) return refused
    return open(id)
  }
  return refused
}
