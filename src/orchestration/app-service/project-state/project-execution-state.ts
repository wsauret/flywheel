import { Context, Effect, Layer, ManagedRuntime } from "effect"
import { EventReaderService, EventStoreService, EventStoreWriterLaneService, EventStoreWriterService, type EventStoreRuntime, type RuntimeEventState } from "../../../infra/substrate/store/event-store-effect.js"
import type { EventStoreItemSettlement, EventStoreWriteItem } from "../../../infra/substrate/store/event-store-types.js"
import { createEventStoreWriterLane } from "../../../infra/substrate/store/event-store-writer-lane.js"
import { ProjectStateRefusedError, ProjectStateUnavailableError, storedSettlement, type ProjectStateClient } from "./project-state-client.js"

/** Acquires transport backpressure after state startup without opening SQLite.
 * The account must keep state and its generation alive until this runtime is disposed.
 * Disposal drains local writes and closes only stored subscriptions.
 * State refusals and commit conflicts retain their typed errors.
 * The state client is the one reader of the executor. Held projections, run
 * controls, and reconciliation lanes are keyed by reader identity, so a hold
 * and its release must name the same object. */
export async function createProjectExecutionState(state: ProjectStateClient) {
  await state.capturePosition()
  const layer = Layer.effectContext(Effect.acquireRelease(
    Effect.sync(() => openExecutionStore(state)),
    (store) => Effect.promise(() => store.close()),
  ).pipe(Effect.map((store) => Context.make(EventReaderService, state).pipe(
    Context.add(EventStoreService, store),
    Context.add(EventStoreWriterService, store),
    Context.add(EventStoreWriterLaneService, store.writerLane),
  ))))
  const eventStoreRuntime: EventStoreRuntime = ManagedRuntime.make(layer)
  try {
    const eventStore = await eventStoreRuntime.runPromise(EventStoreService)
    return {
      eventStoreRuntime,
      eventStore,
      eventReader: state,
      eventWriter: eventStore,
      writerLane: eventStore.writerLane,
      sessionManager: state.sessions,
    }
  } catch (error) {
    await eventStoreRuntime.dispose()
    throw error
  }
}

/** One batch is in flight to the state Worker at a time, and a batch takes no
 *  further item once it holds this many facts. An interrupt's write cannot
 *  pass an item already sent, so this bound is what makes its priority count:
 *  with batches of 256 facts, the priority gained nothing. */
const MAX_FACTS_IN_FLIGHT = 4

function openExecutionStore(state: ProjectStateClient): RuntimeEventState {
  const lane = createEventStoreWriterLane({
    // Sends the items in order without a wait for each answer. The channel and
    // the state Worker's execution lane are FIFO, so the items commit in that
    // order. Each remote item is its own transaction and settles alone, so a
    // later transport failure cannot retry or erase an earlier committed item.
    async commitItems(items, settled) {
      // Content is immutable and commits no fact, so all of it is staged at
      // once; an append goes out only after its own content is stored.
      const staged = items.map((item) => state.hoistSessionContent(item).then((sent) => ({ sent }), (error: unknown) => ({ error })))
      const settlements: Promise<EventStoreItemSettlement>[] = []
      for (const [index, content] of staged.entries()) {
        const ready = await content
        const outcome = "error" in ready ? Promise.reject(ready.error) : append(ready.sent)
        settlements.push(outcome.catch((error: unknown): EventStoreItemSettlement => ({ kind: "rejected", error })).then((settlement) => {
          settled?.(index, settlement)
          return settlement
        }))
      }
      return Promise.all(settlements)
    },
  }, { maxBatchEvents: MAX_FACTS_IN_FLIGHT })

  async function append(item: EventStoreWriteItem): Promise<EventStoreItemSettlement> {
    const result = await state.control({ kind: "append", item })
    if (result.kind === "failed") throw result.error
    if (result.kind === "refused") throw new ProjectStateRefusedError(result.reason, result.message)
    const settlement = result.kind === "stored" && result.settlements.length === 1 ? result.settlements[0] : undefined
    if (!settlement) throw new ProjectStateUnavailableError("atomic append returned an invalid settlement")
    return storedSettlement(item, settlement)
  }
  const subscriptions = new Set<() => void>()
  let closing: Promise<void> | undefined
  return {
    capturePosition: state.capturePosition,
    latestPosition: state.latestPosition,
    readPage: state.readPage,
    readSlice: state.readSlice,
    contentFor: state.contentFor,
    readSessionContentNode: state.readSessionContentNode,
    readSessionContentRange: state.readSessionContentRange,
    readSessionContentText: state.readSessionContentText,
    readLatestPayloadByAggregateAndType: state.readLatestPayloadByAggregateAndType,
    readLatestByAggregateAndTypes: state.readLatestByAggregateAndTypes,
    readInFlight: state.readInFlight,
    sessionsWithInFlight: state.sessionsWithInFlight,
    inFlightProfileKeys: state.inFlightProfileKeys,
    countByAggregate: state.countByAggregate,
    aggregateSeq: state.aggregateSeq,
    append: lane.append,
    appendBatch: lane.appendBatch,
    appendGuarded: lane.appendGuarded,
    appendBatchGuarded: lane.appendBatchGuarded,
    stageSessionContentNodes: lane.stageSessionContentNodes,
    putInFlight: lane.putInFlight,
    dropInFlight: lane.dropInFlight,
    swapInFlight: lane.swapInFlight,
    swapInFlightBatch: lane.swapInFlightBatch,
    openInterruptWindow: lane.openInterruptWindow,
    pruneSupersededEvents: state.writer.pruneSupersededEvents,
    pruneSupersededKeyedEvents: state.writer.pruneSupersededKeyedEvents,
    writerLane: lane,
    onStored(listener) {
      const stop = state.onStored(listener)
      const unsubscribe = () => { stop(); subscriptions.delete(unsubscribe) }
      subscriptions.add(unsubscribe)
      return unsubscribe
    },
    close() {
      closing ??= (async () => {
        try {
          const drained = await lane.dispose()
          if (drained.kind === "failed") throw new Error(`execution writer lane drain failed: ${drained.error.message}`)
        } finally {
          for (const stop of subscriptions) stop()
        }
      })()
      return closing
    },
  }
}
