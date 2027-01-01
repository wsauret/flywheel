import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import type { TriggerRow } from "../../../protocol/modules/triggers.js"
import { reasonsSchema, sourceSchema } from "./source.js"

const aggregateId = "project:triggers"
const watchSchema = Schema.Struct({
  ownerId: Schema.NonEmptyString,
  targetId: Schema.NonEmptyString,
  source: sourceSchema,
  instructions: Schema.NonEmptyString,
  paused: Schema.Boolean,
  status: Schema.NonEmptyString,
  nextAt: Schema.Int,
  cursor: Schema.NullOr(Schema.String),
  lastEvent: Schema.NullOr(Schema.String),
  failures: Schema.Int,
  pending: Schema.NullOr(Schema.Struct({ batchId: Schema.NonEmptyString, final: Schema.Boolean, reasons: reasonsSchema })),
})
export type Watch = typeof watchSchema.Type

const changed = defineFact({
  type: "trigger.watch.changed",
  version: 1,
  actor: Schema.Literal("system"),
  payload: Schema.Struct({ id: Schema.NonEmptyString, watch: Schema.NullOr(watchSchema) }),
})
const decode = Schema.decodeUnknownSync(changed, { onExcessProperty: "error" })

export function watchChange(event: StoredFact) {
  return event.aggregateId === aggregateId ? parseProjectionFact(event, decode).payload : undefined
}

function timerRule(seconds: number | null): string {
  if (seconds === null) return "Once"
  const [size, unit] = seconds % 86_400 === 0 ? [86_400, "day"] :
    seconds % 3600 === 0 ? [3600, "hour"] :
    seconds % 60 === 0 ? [60, "minute"] : [1, "second"]
  return seconds === size ? `Every ${unit}` : `Every ${seconds / size} ${unit}s`
}

export function triggerRow(id: string, watch: Watch): TriggerRow {
  const { source, ownerId, targetId, instructions, paused, lastEvent, status } = watch
  const title = source.kind === "pull" ? `${source.repo}#${source.number}` : instructions.split("\n")[0] || "Scheduled task"
  const rule = source.kind === "pull" ? `Until ${source.until}` : timerRule(source.everySeconds)
  return { id, ownerId, targetId, title, status, instructions, rule, paused, lastEvent, nextAt: paused ? null : watch.nextAt }
}

export function watchProjection(reader: AsyncEventStateReadSurface) {
  return heldProjection(reader, aggregateId, () => createEventProjection(reader, {
    name: aggregateId, aggregateId, foldsPushedFacts: true,
    initialState: () => ({ seq: -1, watches: new Map<string, Watch>() }),
    reduce(state, event) {
      const { id, watch } = parseProjectionFact(event, decode).payload
      if (watch) state.watches.set(id, watch)
      else state.watches.delete(id)
      state.seq = event.seq
      return state
    },
  }))
}

/** Guard against a deletion, control or another executor that overtook the read. */
export async function updateWatch(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter, id: string,
  change: (current: Watch | undefined, all: ReadonlyMap<string, Watch>) => Watch | null | undefined) {
  const projection = watchProjection(reader)
  for (;;) {
    const { watches, seq } = await projection.replay()
    const watch = change(watches.get(id), watches)
    if (watch === undefined) return
    const result = await writer.appendGuarded({
      aggregateId, type: "trigger.watch.changed", version: 1, actor: "system",
      sessionId: "triggers", expectedSeq: seq + 1, timestamp: Date.now(), payload: { id, watch },
    })
    if (result.kind !== "stored") continue
    return (await projection.apply(result.events)).watches.get(id)
  }
}

/** The deletion path reads installed history, even while the module is off. */
export const triggerRetention = {
  async protectedSessionIds(reader: AsyncEventStateReadSurface) {
    const { watches } = await watchProjection(reader).replay()
    return [...watches.values()].flatMap((watch) => watch.paused ? [] : [watch.ownerId, watch.targetId])
  },
  async retireSessions(reader: AsyncEventStateReadSurface, writer: AsyncEventWriter, ids: readonly string[]) {
    const removed = new Set(ids)
    const { watches } = await watchProjection(reader).replay()
    for (const [id, watch] of watches) {
      if (removed.has(watch.ownerId) || removed.has(watch.targetId)) await updateWatch(reader, writer, id, (current) => current ? null : undefined)
    }
  },
}
