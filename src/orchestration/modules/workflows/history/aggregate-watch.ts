import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import { CorruptEventRowError, type AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"

/** Routes the facts committed after its last advance to the ids that watch
 *  the aggregates they name. One read of the watched aggregates serves every
 *  id, so the cost of an advance follows the facts of those aggregates,
 *  never the number of ids, the facts of other aggregates, or the history. */
export function createAggregateWatch(reader: AsyncEventReadSurface) {
  const watchers = new Map<string, Set<string>>()
  const watched = new Map<string, readonly string[]>()
  let through: number | undefined

  function forget(id: string): void {
    for (const aggregate of watched.get(id) ?? []) {
      const ids = watchers.get(aggregate)
      ids?.delete(id)
      if (ids?.size === 0) watchers.delete(aggregate)
    }
    watched.delete(id)
  }

  return {
    /** Replaces what `id` watches with `aggregates`, from the last advance on. */
    watch(id: string, aggregates: readonly string[]): void {
      forget(id)
      watched.set(id, aggregates)
      for (const aggregate of aggregates) {
        let ids = watchers.get(aggregate)
        if (!ids) watchers.set(aggregate, ids = new Set())
        ids.add(id)
      }
    },

    forget,

    /** Reads the facts of the watched aggregates committed after the last
     *  advance through `head`, and returns the ids that watch an aggregate
     *  one of them names. Each such id loses its watch. A read that fails
     *  keeps the range, so the next advance routes it. */
    async advance(head: number): Promise<ReadonlySet<string>> {
      const from = through
      const moved = new Set<string>()
      if (from === undefined || watchers.size === 0 || head <= from) {
        through = Math.max(head, from ?? head)
        return moved
      }
      const aggregateIds = [...watchers.keys()]
      for (let after = from; after < head;) {
        const page = await reader.readPage({ aggregateIds }, head, after, true, "deferred")
        for (const fact of page.facts) {
          for (const id of watchers.get(fact instanceof CorruptEventRowError ? fact.row.aggregateId : fact.aggregateId) ?? []) moved.add(id)
        }
        if (page.continuationPosition === null) break
        after = page.continuationPosition
        await yieldToNextTask()
      }
      through = head
      for (const id of moved) forget(id)
      return moved
    },
  }
}

export type AggregateWatch = ReturnType<typeof createAggregateWatch>
