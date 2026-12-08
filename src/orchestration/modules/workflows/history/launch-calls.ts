import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface, FactQuery, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { resultToolUseId } from "../../../session/control/children/child-reconciliation-index.js"
import { loadToolExecutionTimelineFromEvents, TOOL_EXECUTION_FACT_TYPES } from "../../../session/runtime-facts/tool-execution-projection.js"
import type { ToolExecutionEntry } from "../../../session/runtime-facts/tool-execution-types.js"

/** The parent facts that settle a launching call, correct its result, or
 *  pass its result with a Resume. */
const LAUNCH_RESULT_FACT_TYPES = ["tool.result.recorded", "workflow.tool_result.corrected", "workflow.tool_result.resumed"] as const

/** Each result fact of the parent after the fold's seed, in order: its
 *  call's id and its position. The fold appends to it in place. */
interface ResultLog {
  readonly results: { readonly toolUseId: string; readonly position: number }[]
}

/** What one read of the launching calls found: every tracked call, and the
 *  ids of the calls that changed since the read before it. */
interface LaunchCalls {
  readonly calls: ReadonlyMap<string, ToolExecutionEntry | undefined>
  readonly changed: ReadonlySet<string>
}

/** Reads the launching calls of a parent's workflow cards. One held fold of
 *  the parent's result facts, which starts at the committed position and
 *  advances by the facts after it, routes each result, correction, and
 *  Resume to its call id. The reader keeps the facts of every call it
 *  tracks and folds each routed fact into them, read by its position, so a
 *  call that moved costs a read of its new facts alone. Only a call that it
 *  starts to track is read through its whole history, and the calls that
 *  start together share one read. A parent fact that settles no launch
 *  reads no call, whatever the number of cards. */
export function createLaunchCallReader(reader: AsyncEventStateReadSurface, parentSessionId: string) {
  const aggregateId = `session:${parentSessionId}`
  const results = heldProjection(reader, `workflow-launch-results:${parentSessionId}`, () => createEventProjection<ResultLog>(reader, {
    name: "workflow-launch-results",
    aggregateId,
    factTypes: LAUNCH_RESULT_FACT_TYPES,
    seed: async () => ({ state: { results: [] }, position: await reader.capturePosition() }),
    initialState: () => ({ results: [] }),
    reduce: (state, fact) => {
      state.results.push({ toolUseId: parseProjectionFact(fact, () => resultToolUseId(fact)), position: fact.position })
      return state
    },
    // A result that does not read names no call, and the session's own
    // tool-execution projection reports it.
    reduceCorruptRow: (state) => state,
    reduceUnreadableFact: (state) => state,
  }))
  // The results of the fold that the last read routed.
  let routed = 0
  let tracked: ReadonlySet<string> = new Set()
  // The facts of every call that a read found, in position order.
  let facts: StoredFact[] = []
  const positions = new Set<number>()
  let calls = new Map<string, ToolExecutionEntry | undefined>()
  return {
    /** Tracks exactly the calls `toolUseIds` from the next read on. */
    track(toolUseIds: Iterable<string>): void {
      tracked = new Set(toolUseIds)
    },

    /** Every tracked call, undefined for one that the parent never recorded,
     *  with the calls that changed since the last read. */
    async read(): Promise<LaunchCalls> {
      const { results: log } = await results.replay()
      const moved = new Set<number>()
      const changed = new Set<string>()
      const through = log.length
      for (const { toolUseId, position } of log.slice(routed, through)) {
        if (!calls.has(toolUseId)) continue
        changed.add(toolUseId)
        if (!positions.has(position)) moved.add(position)
      }
      const unseen = [...tracked].filter((id) => !calls.has(id))
      for (const id of unseen) changed.add(id)
      const read = await Promise.all([
        moved.size === 0 ? [] : readFacts({ aggregateId, types: TOOL_EXECUTION_FACT_TYPES, positions: [...moved] }),
        unseen.length === 0 ? [] : readFacts({ aggregateId, types: TOOL_EXECUTION_FACT_TYPES, toolUseIds: unseen }),
      ])
      // A read that fails routes the same results again.
      routed = through
      // A fact that both reads return, or that a read before them held, folds once.
      const added = read.flat().filter((fact) => !positions.has(fact.position) && positions.add(fact.position))
      if (added.length > 0 || changed.size > 0) {
        facts = [...facts, ...added].sort((left, right) => left.position - right.position)
        const timeline = new Map(loadToolExecutionTimelineFromEvents(facts).map((tool) => [tool.toolUseId, tool]))
        calls = new Map([...tracked].map((id) => [id, timeline.get(id)]))
      } else if (calls.size !== tracked.size) {
        calls = new Map([...tracked].map((id) => [id, calls.get(id)]))
      }
      return { calls, changed }
    },
  }

  async function readFacts(query: FactQuery): Promise<StoredFact[]> {
    return (await reader.readSlice(query)).facts.filter((fact): fact is StoredFact => !(fact instanceof Error))
  }
}
