/** Where an agent works, decided once at its launch and recorded with its session (PI-CLOUD-005, ARCH-RUNTIME-104). */

import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import { Log } from "../../../../infra/diagnostics/log.js"
import { defineFact } from "../../../../infra/substrate/facts/event-registry.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import type { ExecutionEnvironmentLaunch } from "../../../module-contract/module-execution-environments.js"
import { prepareSessionFactAppend } from "../../../session/persistence/session-fact-writer.js"
import type { CloudPlace } from "../aws/identity/identity-store.js"
import type { CloudAgentsProject } from "../config.js"
import type { StoredImage } from "../image/image-store.js"
import { OwnerSchema } from "./life/machine-holds.js"
import type { ServingImage } from "./life/start-groups.js"

const log = Log.create({ service: "cloud-agents" })

const PlacementSchema = Schema.Union([
  Schema.Struct({
    place: Schema.Literal("cloud-machine"),
    /** The account and region that hold the agent's machines, also after the project moved to others. */
    account: Schema.String,
    region: Schema.String,
    /** The top of the work tree that the machine copies. */
    workTree: Schema.String,
    // Compatibility: last written by v0.1.7.
    // Earlier placements identify the origin only in the agent and machine records.
    origin: Schema.optionalKey(OwnerSchema),
  }),
  Schema.Struct({
    place: Schema.Literal("this-computer"),
    because: Schema.Literals(["setting", "publication", "launch", "directory", "measurement"]),
  }),
])
type Placement = typeof PlacementSchema.Type
/** The place of an agent that works on a cloud machine. */
export type AgentPlace = Omit<Extract<Placement, { place: "cloud-machine" }>, "place">

const placed = defineFact({ type: "cloud_machine.placed", version: 1, actor: Schema.Literal("flywheel"), payload: PlacementSchema })
export const PlacementFactSchemas = [placed] as const
const decodePlaced = Schema.decodeUnknownSync(placed, { onExcessProperty: "error" })

/** The account and region that hold an image. */
export function placeOf(imageArn: string): CloudPlace {
  const parts = imageArn.split(":")
  return { account: parts[4] ?? "", region: parts[3] ?? "" }
}

/** The image from which the machines of a project start in one account and region, or undefined for none. */
export function servingImage(images: ReadonlyMap<string, StoredImage>, addressName: string, { account, region }: CloudPlace): ServingImage | undefined {
  for (const [arn, { projectRoot: name, active }] of images) {
    const place = placeOf(arn)
    if (name === addressName && place.account === account && place.region === region && active) return { arn, version: active.version, inputs: active.inputs }
  }
  return undefined
}

/** The Git work tree of a directory: its top, and the repository that every work tree of a project shares. */
interface WorkTree {
  readonly top: string
  readonly repository: string
}

type PlacementReader = Pick<AsyncEventStateReadSurface, "readLatestByAggregateAndTypes">

export interface PlacementInput {
  readonly launch: Pick<ExecutionEnvironmentLaunch, "sessionId" | "projectRoot" | "executionCwd" | "publishes" | "needsThisComputer" | "headless" | "continued" | "settles" | "chat" | "repeatsMeasurement">
  /** The person's choice for the project, or undefined when it is not set up. */
  readonly project: CloudAgentsProject | undefined
  /** Captured at placement, before either the request or the agent's files can be saved. */
  readonly origin?: () => AgentPlace["origin"]
  /** Whether an image serves the project in an account and region. Asked only for a project that is set up. */
  readonly hasImage: (place: CloudPlace) => boolean
  /** Undefined for a directory in no Git work tree. */
  readonly workTreeOf: (directory: string) => Promise<WorkTree | undefined>
  readonly reader: PlacementReader
  readonly writer: Pick<AsyncEventWriter, "append">
}

async function readPlacement(reader: PlacementReader, sessionId: string): Promise<Placement | undefined> {
  const [recorded] = await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, ["cloud_machine.placed"])
  return recorded && parseProjectionFact(recorded, decodePlaced).payload
}

/** The place on a cloud machine that the launch of a session recorded, or undefined for none. */
export async function recordedPlace(reader: PlacementReader, sessionId: string): Promise<AgentPlace | undefined> {
  const placement = await readPlacement(reader, sessionId)
  return placement && onMachine(placement)
}

/** The agent's place on a cloud machine, or undefined for the project's computer. A new agent of a project without a setup
 *  or an image reads and records nothing. A session that ran before without a record worked on the project's computer. */
export async function placeAgent({ launch, project, hasImage, origin, workTreeOf, reader, writer }: PlacementInput): Promise<AgentPlace | undefined> {
  const { sessionId, headless, continued } = launch
  if (headless || (!continued && project === undefined)) return undefined
  // An exit can cut a launch before its agent has a history, so a set-up project always asks for the record.
  const recorded = await readPlacement(reader, sessionId)
  // An attached chat can outlive many placements. Only a lease that is still in flight owns the earlier one.
  if (recorded && (!launch.chat || continued)) return onMachine(recorded)
  if (continued || launch.settles || project === undefined || !hasImage(project)) return undefined

  const decision = await decide(launch, project, workTreeOf)
  const owner = decision.place === "cloud-machine" && origin?.()
  const placement = owner ? { ...decision, origin: owner } : decision
  if (isDeepStrictEqual(recorded, placement)) return onMachine(placement)
  await writer.append(prepareSessionFactAppend(sessionId, { type: "cloud_machine.placed", version: 1, actor: "flywheel", payload: placement }))
  log.info("agent placed", { sessionId, place: placement.place, ...(placement.place === "this-computer" ? { because: placement.because } : { region: placement.region }) })
  return onMachine(placement)
}

function onMachine(placement: Placement): AgentPlace | undefined {
  if (placement.place !== "cloud-machine") return undefined
  const { place: _place, ...at } = placement
  return at
}

/** The facts that cost nothing decide before those that read Git or the store. */
async function decide(launch: PlacementInput["launch"], { agents, account, region }: CloudAgentsProject, workTreeOf: PlacementInput["workTreeOf"]): Promise<Placement> {
  const here = (because: Extract<Placement, { place: "this-computer" }>["because"]): Placement => ({ place: "this-computer", because })
  if (agents === "this-computer") return here("setting")
  if (launch.publishes) return here("publication")
  if (launch.needsThisComputer) return here("launch")
  const [own, project] = await Promise.all([workTreeOf(launch.executionCwd), workTreeOf(launch.projectRoot)])
  if (own === undefined || own.repository !== project?.repository) return here("directory")
  if (await launch.repeatsMeasurement()) return here("measurement")
  return { place: "cloud-machine", account, region, workTree: own.top }
}
