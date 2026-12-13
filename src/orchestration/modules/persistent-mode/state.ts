import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { PersistentModeSchema, type PersistentMode } from "../../../protocol/modules/persistent-mode.js"

const modeChanged = defineFact({
  type: "persistent.mode.changed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ mode: PersistentModeSchema }),
})

export const PersistentFactSchemas = [modeChanged] as const

const decodeChoice = Schema.decodeUnknownSync(modeChanged, { onExcessProperty: "error" })

/** Decode a committed choice for the projection or a whole-value client update. */
export function persistentChoice(event: StoredFact) {
  return parseProjectionFact(event, decodeChoice).payload
}

/** Each choice replaces the previous one. A cold chat needs only its latest choice. */
export function createPersistentProjection(reader: AsyncEventStateReadSurface, sessionId: string) {
  const key = `persistent:${sessionId}`
  const aggregateId = `session:${sessionId}`
  const factTypes = ["persistent.mode.changed"]
  const projection = heldProjection(reader, key, () => createEventProjection(reader, {
    name: key,
    aggregateId,
    factTypes,
    initialState: (): ReturnType<typeof persistentChoice> => ({ mode: "auto" }),
    async seed() {
      const [latest] = await reader.readLatestByAggregateAndTypes(aggregateId, factTypes)
      return latest && { state: persistentChoice(latest), position: latest.position }
    },
    reduce: (_, event) => persistentChoice(event),
  }))
  return { replay: async (): Promise<PersistentMode> => (await projection.replay()).mode }
}
