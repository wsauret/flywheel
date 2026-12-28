/** The holds of a project's cloud machines: one in-flight cell of the agent's session for each machine
 *  (ARCH-RUNTIME-101, ARCH-SUBSTRATE-024). */

import { randomUUID } from "node:crypto"
import { Option, Schema } from "effect"
import { Log } from "../../../../../infra/diagnostics/log.js"
import type { ServeLane } from "../../../../../infra/platform/cli-subprocess.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightPayload } from "../../../../../infra/substrate/store/event-store-types.js"
import type { AwsClient } from "../../aws/aws-client.js"
import { runMachine, type MachineClaim, type RunningMachine } from "../../aws/machines.js"
import { IDLE, LONGEST_LIFE_MS } from "../machine-limits.js"

const log = Log.create({ service: "cloud-agents" })

export const HOLD_IN_FLIGHT_KIND = "cloud-machine.hold"

/** Who wrote a cell. `projectRoot` is the project's `address.name`, which stays when its folder is renamed. A copied project
 *  has another name or installation, so the cells that came with it are not its own. */
export const OwnerSchema = Schema.Struct({ installation: Schema.String, lane: Schema.String, projectRoot: Schema.String })

const HoldSchema = Schema.Struct({
  version: Schema.Literal(1),
  owner: OwnerSchema,
  /** The image that the request names, whose ARN holds the account and the region. */
  imageArn: Schema.String,
  imageVersion: Schema.String,
  requestedAtMs: Schema.Number,
  /** Absent until AWS's answer to the request is recorded. */
  machineId: Schema.optionalKey(Schema.String),
  /** No agent uses the machine any more, and AWS did not confirm its end yet. */
  ending: Schema.optionalKey(Schema.Literal(true)),
})
const decodeHold = Schema.decodeUnknownOption(HoldSchema, { onExcessProperty: "error" })

export interface MachineHold extends Omit<typeof HoldSchema.Type, "version" | "owner"> {
  readonly sessionId: string
  /** Names the request at AWS, which answers a repeated one with the same machine. */
  readonly clientToken: string
}

/** A machine of this project that another Flywheel holds, such as the one of a container whose store joined. Only that
 *  Flywheel can reach or end it, and nobody here knows whether it still runs. */
interface ForeignMachine extends Pick<MachineHold, "sessionId" | "clientToken" | "imageArn" | "machineId" | "requestedAtMs"> {
  readonly installation: string
  readonly lane: string
}

/** Whose holds and agents a runtime serves. */
export interface HoldOwner {
  /** Read at each use, because the first setup of a lane can make it after the project opened. Undefined before. */
  readonly installation: string | undefined
  readonly lane: ServeLane
  /** The project's `address.name`. */
  readonly projectRoot: string
}

/** The owner as a cell states it.
 *  @throws {Error} Without an installation, because no later runtime would know the cell as its own. */
export function ownerCell({ installation, lane, projectRoot }: HoldOwner): typeof OwnerSchema.Type {
  if (installation === undefined) throw new Error("Cloud agents are not set up on this computer. Set up cloud agents again.")
  return { installation, lane, projectRoot }
}

const isOwn = (cell: Partial<typeof OwnerSchema.Type>, owner: HoldOwner): boolean =>
  cell.projectRoot === owner.projectRoot && cell.lane === owner.lane && cell.installation !== undefined && cell.installation === owner.installation

export function unverifiedOrigin(cause?: unknown): Error {
  return new Error("Flywheel cannot verify which installation started this cloud agent. Its saved work stays in place. Reopen the project with the original Flywheel installation and retry.", { cause })
}

/** A launch can leave a hold before its agent has a state. All the records must agree on one local installation.
 *  A joined store transfers only files, never authority over its machines. */
export async function agentOrigin({ reader, writer, sessionId, current, saved, installationOf, placement }: {
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight">
  readonly writer: Pick<AsyncEventWriter, "dropInFlight">
  readonly sessionId: string
  readonly current: HoldOwner
  readonly saved: Partial<typeof OwnerSchema.Type> | undefined
  readonly installationOf: (lane: ServeLane) => string | undefined
  readonly placement: typeof OwnerSchema.Type | undefined
}) {
  if (saved && saved.installation === undefined && saved.lane === undefined) return { owner: current, held: [] }
  const held: MachineHold[] = []
  let origin: HoldOwner | undefined
  const check = ({ installation, lane, projectRoot }: Partial<typeof OwnerSchema.Type>) => {
    if (!installation || (lane !== "dev" && lane !== "installed") || projectRoot !== current.projectRoot) throw unverifiedOrigin()
    if (!origin) {
      let local: string | undefined
      try { local = installationOf(lane) } catch (error) { throw unverifiedOrigin(error) }
      if (installation !== local) throw unverifiedOrigin()
      origin = { installation, lane, projectRoot }
    } else if (origin.installation !== installation || origin.lane !== lane) throw unverifiedOrigin()
  }
  if (saved) check(saved)
  if (placement) check(placement)
  for (const { key: clientToken, payload } of await reader.readInFlight(sessionId, HOLD_IN_FLIGHT_KIND)) {
    const cell = Option.getOrUndefined(decodeHold(payload))
    if (!cell) throw unverifiedOrigin()
    const { version: _version, owner, ...hold } = cell
    if (owner.projectRoot !== current.projectRoot) {
      await writer.dropInFlight(sessionId, HOLD_IN_FLIGHT_KIND, clientToken)
      log.info("a cloud machine hold from a copied project was dropped", { sessionId, clientToken })
      continue
    }
    check(owner)
    if (!hold.ending && held.some(other => !other.ending)) throw unverifiedOrigin()
    held.push({ ...hold, sessionId, clientToken })
  }
  return { owner: origin ?? current, held }
}

/** The cell of a store that joins the project `addressName`. It keeps its installation and lane, because only the identity
 *  that started a machine can end it. AWS ends the machine of another one for its silence (PI-CLOUD-016). */
export function joinedHold(payload: InFlightPayload, addressName: string): InFlightPayload {
  const cell = Option.getOrUndefined(decodeHold(payload))
  return cell === undefined ? payload : { ...cell, owner: { ...cell.owner, projectRoot: addressName } }
}

export interface MachineHolds {
  /** Settles once the hold is durable. Only then may the caller request the machine. */
  write(request: Pick<MachineHold, "sessionId" | "imageArn" | "imageVersion">): Promise<MachineHold>
  /** Records the machine that AWS answered. */
  name(hold: MachineHold, machineId: string): Promise<MachineHold>
  /** Records that the machine must end. Whoever finds this hold later ends it. */
  ending(hold: MachineHold): Promise<MachineHold>
  /** Forgets a machine that ended, or a request that AWS refused. */
  drop(hold: MachineHold): Promise<void>
  of(sessionId: string): Promise<readonly MachineHold[]>
  /** Every hold of this owner. It drops the holds that came with a copy of another project, and those of another Flywheel
   *  that are older than any machine can be. */
  all(): Promise<readonly MachineHold[]>
  foreign(): Promise<readonly ForeignMachine[]>
  /** What the sweep must spare. A hold that this release cannot read claims a machine that nobody can name. */
  claims(imageArn?: string): Promise<readonly MachineClaim[]>
}

export function createMachineHolds({ reader, writer, owner, now = Date.now }: {
  readonly reader: Pick<AsyncEventStateReadSurface, "readInFlight" | "sessionsWithInFlight">
  readonly writer: Pick<AsyncEventWriter, "putInFlight" | "dropInFlight">
  readonly owner: HoldOwner
  readonly now?: () => number
}): MachineHolds {
  const put = async (hold: MachineHold): Promise<MachineHold> => {
    const { sessionId, clientToken, ...cell } = hold
    await writer.putInFlight(sessionId, HOLD_IN_FLIGHT_KIND, clientToken, { version: 1, owner: ownerCell(owner), ...cell })
    return hold
  }
  const drop = (sessionId: string, clientToken: string): Promise<void> => writer.dropInFlight(sessionId, HOLD_IN_FLIGHT_KIND, clientToken)

  const readAll = async (sessionIds: readonly string[], protectedImage?: string) => {
    const own: MachineHold[] = []
    const foreign: ForeignMachine[] = []
    let dropped = 0
    let unreadable = 0
    for (const sessionId of sessionIds) {
      for (const { key: clientToken, payload } of await reader.readInFlight(sessionId, HOLD_IN_FLIGHT_KIND)) {
        const cell = Option.getOrUndefined(decodeHold(payload))
        if (cell === undefined) {
          unreadable += 1
          continue
        }
        const { version: _version, owner: of, ...hold } = cell
        const { installation, lane, projectRoot } = of
        const { imageArn, machineId, requestedAtMs } = hold
        if (protectedImage !== undefined && imageArn !== protectedImage) continue
        if (isOwn(of, owner)) own.push({ ...hold, sessionId, clientToken })
        else if (projectRoot === owner.projectRoot && (protectedImage !== undefined || now() - requestedAtMs < LONGEST_LIFE_MS)) foreign.push({ sessionId, clientToken, imageArn, requestedAtMs, installation, lane, ...(machineId === undefined ? {} : { machineId }) })
        else {
          dropped += 1
          await drop(sessionId, clientToken)
        }
      }
    }
    if (dropped > 0) log.info("holds of cloud machines that came with a copied project, or whose machine is over, were dropped", { holds: dropped })
    if (unreadable > 0) log.warn("holds of cloud machines have a form that this release cannot read; they are left in place", { holds: unreadable })
    return { own, foreign, unreadable }
  }
  const everywhere = async (arn?: string) => await readAll(await reader.sessionsWithInFlight(HOLD_IN_FLIGHT_KIND), arn)

  return {
    write: (request) => put({ ...request, clientToken: randomUUID(), requestedAtMs: now() }),
    name: (hold, machineId) => put({ ...hold, machineId }),
    ending: (hold) => put({ ...hold, ending: true }),
    drop: ({ sessionId, clientToken }) => drop(sessionId, clientToken),
    of: async (sessionId) => (await readAll([sessionId])).own,
    all: async () => (await everywhere()).own,
    foreign: async () => (await everywhere()).foreign,
    async claims(imageArn) {
      // Even an unverified installation can still hold a machine of the image that the sweep lists.
      const { own, foreign, unreadable } = await everywhere(imageArn)
      const held = imageArn === undefined ? own : [...own, ...foreign]
      return [...held.map(({ machineId }): MachineClaim => machineId === undefined ? {} : { machineId }), ...unreadable > 0 ? [{}] : []]
    },
  }
}

/** Requests the machine that a hold names. A repeated request answers the same machine again. */
export const runHeld = (aws: AwsClient, { imageArn, imageVersion, clientToken }: MachineHold): Promise<RunningMachine> =>
  runMachine(aws, { imageArn, imageVersion, clientToken, maximumSeconds: LONGEST_LIFE_MS / 1_000, idle: IDLE })
