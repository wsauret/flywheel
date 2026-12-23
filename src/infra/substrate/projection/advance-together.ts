import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../store/event-store-types.js"
import type { ContentResolver } from "../runtime-facts/tool-content.js"
import type { PositionedEventProjection } from "./event-projection.js"

interface AggregatePage {
  readonly facts: (StoredFact | CorruptEventRowError)[]
  readonly toolContent: ContentResolver
}

/** Advances the projections of many aggregates through one paged tolerant
 *  read of all of them, from the lowest read position among them, where a
 *  replay of each would cost a request per aggregate. The projections fold
 *  one aggregate each and read no tool content. `types` names the types that
 *  they fold; without it they fold every type.
 *
 *  Answers one outcome per member, in order: a fold that fails, such as one
 *  that meets a damaged row it cannot fold, rejects only its own member. A
 *  read that the store does not serve rejects the whole call. SQLite sorts
 *  every remaining row of the named aggregates for each page, so a caller
 *  with many aggregates passes them in groups. */
export async function advanceTogether<S extends object>(
  reader: AsyncEventReadSurface,
  members: readonly { readonly aggregateId: string; readonly projection: PositionedEventProjection<S> }[],
  types?: readonly string[],
): Promise<PromiseSettledResult<S>[]> {
  if (members.length === 0) return []
  const query = { aggregateIds: members.map(({ aggregateId }) => aggregateId), ...(types ? { types } : {}) }
  const pages = new Map<string, AggregatePage[]>(members.map(({ aggregateId }) => [aggregateId, []]))
  let afterPosition = Math.min(...members.map(({ projection }) => projection.getReadPosition()))
  let upperPosition: number | undefined
  for (;;) {
    const page = await reader.readPage(query, upperPosition, afterPosition, true, "deferred")
    upperPosition = page.upperPosition
    const byAggregate = new Map<string, (StoredFact | CorruptEventRowError)[]>()
    for (const fact of page.facts) {
      const aggregateId = fact instanceof CorruptEventRowError ? fact.row.aggregateId : fact.aggregateId
      const facts = byAggregate.get(aggregateId) ?? []
      facts.push(fact)
      byAggregate.set(aggregateId, facts)
    }
    for (const [aggregateId, facts] of byAggregate) pages.get(aggregateId)?.push({ facts, toolContent: page.toolContent })
    if (page.continuationPosition === null) break
    afterPosition = page.continuationPosition
  }
  const ceiling = upperPosition
  return Promise.allSettled(members.map(({ aggregateId, projection }) => projection.foldRead(pages.get(aggregateId) ?? [], ceiling)))
}
