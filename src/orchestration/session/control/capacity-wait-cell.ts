import { Result, Schema } from "effect"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightWrite } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ModelSpeedSchema } from "../../../infra/providers/llm/models/model-speed.js"
import { CAPACITY_WAIT_REASONS } from "../../../infra/substrate/events/error-presentation.js"

const log = Log.create({ service: "capacity-wait" })

/** One session whose agent waits for model capacity until a stated time
 *  (PI-MODEL-039). The executor that serves the project then continues the
 *  session, across any exit (`capacity-wait.ts`). A workflow has no wait of
 *  its own: each of its agents that waits holds one. */
export const CAPACITY_WAIT_IN_FLIGHT_KIND = "session.capacity_wait"

const CapacityWaitCellSchema = Schema.Struct({
  version: Schema.Literal(1),
  /** The epoch-millisecond time that the session continues at. */
  continuesAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The model that the wait waits for and why it cannot serve, which the
   *  notice states after a restart (PI-MODEL-063). */
  // Compatibility: last written by v0.1.7.
  // A wait without a speed checks the full chain, as it did before Fast restricted routes.
  unserved: Schema.optionalKey(Schema.Struct({ speed: Schema.optionalKey(ModelSpeedSchema), model: Schema.NonEmptyString, reason: Schema.Literals(CAPACITY_WAIT_REASONS), answer: Schema.optionalKey(Schema.String) })),
})

export interface CapacityWait extends Omit<typeof CapacityWaitCellSchema.Type, "version"> {
  readonly sessionId: string
}

type CellReader = Pick<AsyncEventStateReadSurface, "readInFlight">

/** The capacity wait that `sessionId` holds. A cell of an unknown shape is
 *  reported, left in place, and read as absent. */
export async function readCapacityWait(reader: CellReader, sessionId: string): Promise<CapacityWait | undefined> {
  const [row] = await reader.readInFlight(sessionId, CAPACITY_WAIT_IN_FLIGHT_KIND)
  if (row === undefined) return undefined
  const decoded = Schema.decodeUnknownResult(CapacityWaitCellSchema, { onExcessProperty: "error" })(row.payload)
  if (Result.isFailure(decoded)) {
    log.warn("capacity wait has a shape this release cannot read; it is left in place", { sessionId, version: String(row.payload.version) })
    return undefined
  }
  const { version: _version, ...wait } = decoded.success
  return { sessionId, ...wait }
}

/** Every capacity wait of the project, or of `only` those sessions. */
export async function readCapacityWaits(reader: Pick<AsyncEventStateReadSurface, "sessionsWithInFlight" | "readInFlight">, only?: readonly string[]): Promise<readonly CapacityWait[]> {
  const sessionIds = only ?? await reader.sessionsWithInFlight(CAPACITY_WAIT_IN_FLIGHT_KIND)
  return (await Promise.all(sessionIds.map((id) => readCapacityWait(reader, id)))).filter((wait) => wait !== undefined)
}

/** Records the wait that `wait.sessionId` holds, in place of an earlier one. */
export async function putCapacityWait(writer: AsyncEventWriter, { sessionId, ...wait }: CapacityWait): Promise<void> {
  await writer.putInFlight(sessionId, CAPACITY_WAIT_IN_FLIGHT_KIND, CAPACITY_WAIT_IN_FLIGHT_KIND, { version: 1, ...wait })
}

/** Retires the wait in the same append as the conversation cut that ends it. */
export const capacityWaitRetirement = {
  op: "drop", kind: CAPACITY_WAIT_IN_FLIGHT_KIND, key: CAPACITY_WAIT_IN_FLIGHT_KIND,
} satisfies InFlightWrite

export async function dropCapacityWait(writer: AsyncEventWriter, sessionId: string): Promise<void> {
  await writer.dropInFlight(sessionId, capacityWaitRetirement.kind, capacityWaitRetirement.key)
}
