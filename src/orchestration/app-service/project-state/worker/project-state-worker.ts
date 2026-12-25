import { pack } from "msgpackr"
import type { StartupReached } from "../../../../protocol/runtime/startup-steps.js"
import { ManagedRuntime } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { asAsyncEventReadSurface, CorruptEventRowError, InFlightSwapConflictError, MAX_STATE_PAGE_EXAMINED_ROWS, pageReadQuery, type AsyncEventStateReadSurface, type EventStoreReadSurface, type EventStoreWriteItem, type FactQuery, type FoldEvidenceRequest, type GuardedAppendResult, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { EventReaderService, EventStoreLive, EventStoreWriterLaneService, EventStoreWriterService, LocalEventStoreService, type LocalEventStoreRuntime } from "../../../../infra/substrate/store/event-store-effect.js"
import { createStoreReadCounter } from "../../../../infra/diagnostics/store-read-counter.js"
import { isStorageFailure } from "../../../../infra/platform/files/system-error.js"
import { resolveProjectionFoldCacheDbFile } from "../../../../infra/platform/files/paths.js"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../infra/substrate/projection/projection-fold-cache.js"
import { runningFoldCodeIdentity } from "../../../../infra/update/distribution/running-build.js"
import { prepareWorkspaceState, type WorkspaceStatePreparation } from "../../../workspace-state/workspace-state.js"
import type { SessionMetadataChange } from "../../../session/manager.js"
import type { RemovedContent, StaleHeldNode } from "../../../session/persistence/storage/staged-content-sweep.js"
import type { FactPassWriter } from "../../../workspace-state/migrations/engine.js"
import { reportStoreReads } from "../../../session/persistence/storage/store-read-totals.js"
import type { ProjectStateSessionsService } from "../project-state-sessions.js"
import { projectStateComposition } from "./project-state-recovery.js"
import { recoveryOwnersOf } from "./session-recovery-gate.js"
import { createHistoryCorrection, registerHistoryCorrection, type HistoryCorrection } from "../../../session/conversation/tree/conversation-history-correction-pass.js"
import {
  boundedProjectStatePage,
  boundedProjectStateSlice,
  decodeProjectStateRequest,
  degradedStoredFact,
  encodeProjectStateResponse,
  encodeProjectStateFact,
  encodeProjectStateClosed,
  encodeProjectStateSessionChange,
  encodeProjectStateStored,
  encodeProjectStateStartupStep,
  PROJECT_STATE_MAX_BYTES,
  PROJECT_STATE_MAX_QUEUED_ITEMS,
  operationUnits,
  type ProjectStateAdmission,
  type ProjectStateContentRow,
  type ProjectStateLane,
  type ProjectStateResponse,
  type ProjectStateResult,
  type ProjectStateServed,
  type ProjectStateSettlement,
  type ProjectStateWorkerInit,
} from "../project-state-protocol.js"
import { sessionsWrittenBy, type ProjectStateControlOperation, type ProjectStateOperation } from "../project-state-operation.js"
import type { WorkerSelf } from "../../../../infra/process/workers/bun-worker-rpc.js"
import { CAPACITY_WAIT_IN_FLIGHT_KIND } from "../../../session/control/capacity-wait-cell.js"
import { projectStateFactReferences, readProjectStateContent } from "./project-state-content.js"
import { boundedEvidenceReader, boundFact } from "../../../session/history/bounded-evidence.js"

interface QueueEntry {
  readonly queuedAt: number
  readonly onServed?: (timing: { queueWaitMs: number; serviceMs: number }) => void
  /** A client's operation, or the Worker's own background task. */
  readonly work: { readonly kind: "operation"; readonly operation: ProjectStateOperation } | { readonly kind: "task"; run(): Promise<void> }
  readonly admission: { readonly bytes: number; readonly units: number }
  readonly resolve: (served: ProjectStateServed) => void
}

interface LaneQueues {
  readonly control: QueueEntry[]
  readonly execution: QueueEntry[]
}

interface LaneTotals {
  readonly control: { items: number; bytes: number }
  readonly execution: { items: number; bytes: number }
}

export function createProjectStateScheduler(
  execute: (operation: ProjectStateOperation) => Promise<ProjectStateServed>,
  limits: { readonly maxQueuedItems?: number; readonly maxQueuedBytes?: number } = {},
) {
  const maxQueuedItems = limits.maxQueuedItems ?? PROJECT_STATE_MAX_QUEUED_ITEMS
  const maxQueuedBytes = limits.maxQueuedBytes ?? PROJECT_STATE_MAX_BYTES
  const queues: LaneQueues = { control: [], execution: [] }
  /** The Worker's own tasks of each lane, which run only while that lane
   *  holds no client item. They hold no client bytes and are bounded by the
   *  Worker's own work, so lane pressure never refuses them. */
  const background: LaneQueues = { control: [], execution: [] }
  const totals: LaneTotals = {
    control: { items: 0, bytes: 0 },
    execution: { items: 0, bytes: 0 },
  }
  let running = false
  let closing = false
  let lastLane: ProjectStateLane = "execution"
  const joined = Promise.withResolvers<void>()

  /** While both lanes hold work, they take turns; a lane alone drains. So
   *  each lane waits at most one transaction of the other. With control
   *  first, a continuous backlog of reads on the control lane starved a
   *  person's message commit on the execution lane for up to 89 s. */
  function nextLane(): ProjectStateLane | undefined {
    const other = lastLane === "control" ? "execution" : "control"
    if (holdsWork(other)) return other
    return holdsWork(lastLane) ? lastLane : undefined
  }

  function holdsWork(lane: ProjectStateLane): boolean {
    return queues[lane].length > 0 || background[lane].length > 0
  }

  async function drain(): Promise<void> {
    if (running) return
    running = true
    try {
      for (;;) {
        const lane = nextLane()
        if (!lane) return
        lastLane = lane
        const entry = queues[lane].shift() ?? background[lane].shift()
        if (!entry) throw new Error(`project state ${lane} queue became empty before drain`)
        const startedAt = performance.now()
        let served: ProjectStateServed
        try {
          if (entry.work.kind === "operation") served = await execute(entry.work.operation)
          else {
            await entry.work.run()
            served = { result: { kind: "ok" } }
          }
        } catch (error) {
          served = { result: { kind: "failed", error: error instanceof Error ? error : new Error(errorMessage(error)) } }
        } finally {
          totals[lane].items -= entry.admission.units
          totals[lane].bytes -= entry.admission.bytes
        }
        entry.onServed?.({ queueWaitMs: Math.round((startedAt - entry.queuedAt) * 10) / 10, serviceMs: durationMs(startedAt) })
        entry.resolve(served)
        // With work still queued, let the port deliver new requests before
        // selecting another transaction. With none, there is nothing to
        // select: the drain ends and the next request starts it again at once.
        // The yield is an immediate, not a timer: Bun clamps a zero timer to
        // about one millisecond, which capped a backlog near a thousand
        // requests per second while the worker sat mostly idle. Port messages
        // still arrive between transactions.
        if (!holdsWork("control") && !holdsWork("execution")) return
        await new Promise<void>((resolve) => { setImmediate(resolve) })
      }
    } finally {
      running = false
      if (closing) joined.resolve()
    }
  }

  const closed = (): Promise<ProjectStateServed> => Promise.resolve({ result: { kind: "failed", error: new Error("project state scheduler closed") } })

  function push(queue: QueueEntry[], entry: Pick<QueueEntry, "work" | "admission" | "onServed">): Promise<ProjectStateServed> {
    return new Promise<ProjectStateServed>((resolve) => {
      queue.push({ ...entry, resolve, queuedAt: performance.now() })
      void drain()
    })
  }

  return {
    enqueue(lane: ProjectStateLane, operation: ProjectStateOperation, admission: ProjectStateAdmission, onServed?: QueueEntry["onServed"]): Promise<ProjectStateServed> {
      if (closing) return closed()
      const total = totals[lane]
      if (total.items + admission.units > maxQueuedItems || total.bytes + admission.bytes > maxQueuedBytes) {
        return Promise.resolve({ result: { kind: "refused", reason: "pressure" } })
      }
      total.items += admission.units
      total.bytes += admission.bytes
      return push(queues[lane], { work: { kind: "operation", operation }, admission, onServed })
    },
    /** Queues the Worker's own work behind every item of its lane, also the
     *  client items that arrive while it waits: it runs only when its lane
     *  holds no client item. It takes turns with work of the other lane and
     *  never runs beside another item. */
    schedule(lane: ProjectStateLane, run: () => Promise<void>): Promise<ProjectStateServed> {
      return closing ? closed() : push(background[lane], { work: { kind: "task", run }, admission: { bytes: 0, units: 0 } })
    },
    close(): Promise<void> {
      closing = true
      if (!running) joined.resolve()
      return joined.promise
    },
  }
}

type GenerationRecovery = Extract<ProjectStateOperation, { kind: "generation.recover" }>

export interface ProjectStateServicePorts {
  readonly reader: EventStoreReadSurface
  /** Claims what the closed generation left. The claimed sessions owe
   *  recovery from then on. */
  recover(): Promise<void>
  /** The sessions that still owe recovery. */
  owedRecoveries(): readonly string[]
  /** Recovers each named session that still owes recovery. */
  settleRecovery(sessionIds: readonly string[]): Promise<void>
  appendWriteItem(item: EventStoreWriteItem): Promise<GuardedAppendResult>
  pruneSupersededEvents(aggregateId: string, eventType: string): number | Promise<number>
  pruneSupersededKeyedEvents(aggregateId: string, eventType: string, payloadKey: string): number | Promise<number>
  /** One erase step of the named deleted sessions; answers the rows deleted. */
  eraseDeletedSessionsStep(sessionIds: readonly string[]): number | Promise<number>
  /** One planned page of superseded rows; answers the rows deleted. */
  pruneSupersededStep(eventType: string, positions: readonly number[]): number | Promise<number>
  /** One incremental-vacuum step; answers the pages freed. */
  incrementalVacuumStep(pages: number): number | Promise<number>
  /** The open of the store that stamps the holds of its staged content, or
   *  null when no staged content may be swept now. */
  sweepableContentOpen(): string | null | Promise<string | null>
  /** One planned page of staged content; answers what was removed. */
  removeStagedContentStep(nodes: readonly StaleHeldNode[]): RemovedContent | Promise<RemovedContent>
  /** Moves the inline prompt text of planned facts to the shared text store. */
  readonly sharePromptText: FactPassWriter
  readonly sessions: ProjectStateSessionsService
  /** The one owner of this store's conversation corrections (ARCH-SUBSTRATE-048). */
  readonly historyCorrection: HistoryCorrection
  notifySessionChange(change: SessionMetadataChange): void
  onStored(listener: (events: readonly StoredFact[]) => void): () => void
  notifyStored(events: readonly StoredFact[]): void
  close(): Promise<void>
}

/** Owns admitted operations and closes its injected state ports only after they settle. */
export function createProjectStateService(ports: ProjectStateServicePorts) {
  const evidenceReader = boundedEvidenceReader(asAsyncEventReadSurface(ports.reader))
  const log = Log.create({ service: "project-state-worker" })
  const notificationFailures = coalesceRepeats<{ readonly error: string }>({
    windowMs: 60_000,
    first: (_, { error }) => log.error("commit notification failed", { error }),
    repeated: (_, repeats) => log.error("commit notification failed repeatedly", { count: repeats.count, windowMs: repeats.windowMs }),
  })
  async function appendAndPublishAdmission(item: EventStoreWriteItem): Promise<ProjectStateSettlement> {
    const result = await ports.appendWriteItem(item)
    if (result.kind === "stored") {
      const ids = new Set<string>()
      const affectsAdmission = (writes: EventStoreWriteItem["inFlight"]) =>
        writes?.some((write) => write.op === "clear_session" || write.kind === CAPACITY_WAIT_IN_FLIGHT_KIND)
      if (affectsAdmission(item.inFlight)) ids.add(item.sessionId)
      for (const event of item.events) if (affectsAdmission(event.inFlight)) ids.add(event.sessionId)
      if (ids.size) ports.notifySessionChange({ kind: "changed", sessionIds: [...ids] })
    }
    if (result.kind !== "stored") return result
    return { kind: "stored", receipts: result.events.map(({ id, position, seq }) => ({ id, position, seq })) }
  }
  const { reader } = ports
  const generations = new Map<string, number>()
  const closed = new Set<string>()
  const pendingRecovery = new Map<string, number>()
  const unsubscribeSessions = ports.sessions.subscribe(ports.notifySessionChange)
  const unsubscribeStored = ports.onStored((events) => {
    try {
      // Stored notifications have no error arm. A small invalid family view
      // enters each subscriber's existing family-degraded path.
      ports.notifyStored(events.map((event) => {
        const fact = boundFact(event)
        return fact instanceof CorruptEventRowError ? degradedStoredFact(event, "Mutation evidence is unavailable") : fact
      }))
    } catch (error) {
      // The commit stands, so its notification must not fail the append.
      notificationFailures.observe("notify", { error: errorMessage(error) })
    }
    // Child reconciliation commits lifecycle and parent delivery in one batch,
    // outside manager commands. Publish its committed lifecycle to both clients.
    const sessionIds = [...new Set(events
      .filter((event) => event.type === "session.lifecycle.changed")
      .map((event) => event.sessionId))]
    if (sessionIds.length > 0) ports.notifySessionChange({ kind: "changed", sessionIds })
  })
  // The store notifies in the same synchronous turn as its commit, so a
  // response's head never passes a notification that is still unsent.
  const scheduler = createProjectStateScheduler(async (operation): Promise<ProjectStateServed> => ({ result: await serve(operation), head: reader.currentPosition() }))
  const repairing = new Set<string>()
  /** Repairs each owed session in its own turn, so foreground work runs
   *  between two repairs. */
  function scheduleRepairs(): void {
    for (const sessionId of ports.owedRecoveries()) {
      if (repairing.has(sessionId)) continue
      repairing.add(sessionId)
      void scheduler.schedule("execution", () => ports.settleRecovery([sessionId])).finally(() => { repairing.delete(sessionId) })
    }
  }
  async function recoverGeneration(operation: GenerationRecovery): Promise<ProjectStateResult> {
    if (pendingRecovery.get(operation.projectId) !== operation.generation) return { kind: "refused", reason: "stale-generation" }
    try {
      await ports.recover()
      pendingRecovery.delete(operation.projectId)
      scheduleRepairs()
      return { kind: "ok" }
    } catch (error) {
      // A full disk or a held lock is a failed write, not unreadable
      // history: the person must free the disk or the lock, not repair data.
      if (isStorageFailure(error)) return { kind: "failed", error: error instanceof Error ? error : new Error(errorMessage(error)) }
      return { kind: "refused", reason: "unsafe-recovery", message: errorMessage(error) }
    }
  }
  async function serve(requestedOperation: ProjectStateOperation): Promise<ProjectStateResult> {
    try {
      let operation = requestedOperation
      if (operation.kind === "execution.operation") {
        const refusal = generationRefusal(generations, closed, operation.projectId, operation.generation)
        if (refusal) return refusal
        operation = operation.operation
      }
      /** The item, with the executor generation that stages its content. */
      const staged = (item: EventStoreWriteItem): EventStoreWriteItem =>
        requestedOperation.kind === "execution.operation" && item.sessionContentNodes ? { ...item, stagingGeneration: requestedOperation.generation } : item
      if (isUpkeepStep(operation)) return await upkeepStep(ports, operation)
      switch (operation.kind) {
        case "position.capture":
          return { kind: "position", position: reader.currentPosition() }
        case "facts.latest-position":
          return { kind: "position", position: reader.readTolerant({ types: [operation.type], order: "desc", limit: 1 })[0]?.position ?? 0 }
        case "facts.latest-payload":
          return { kind: "latest-payload", payload: await evidenceReader.readLatestPayloadByAggregateAndType(operation.aggregateId, operation.type) }
        case "facts.latest-by-types":
          return { kind: "fact-list", facts: await evidenceReader.readLatestByAggregateAndTypes(operation.aggregateId, operation.types) }
        case "in-flight.read":
          return { kind: "in-flight", records: reader.readInFlight(operation.sessionId, operation.kinds, operation.keyPrefix) }
        case "in-flight.sessions":
          return { kind: "session-ids", sessionIds: reader.sessionsWithInFlight(operation.inFlightKind) }
        case "in-flight.profile":
          return { kind: "in-flight.profile", keys: reader.inFlightProfileKeys(operation.inFlightKind, operation.profileId) }
        case "aggregate.count":
          return { kind: "count", count: reader.countByAggregate(operation.aggregateId) }
        case "aggregate.sequence":
          // A sequence read guards a later write: see settlingGuardReads.
          await ports.settleRecovery(recoveryOwnersOf(operation.aggregateId))
          return { kind: "sequence", sequence: reader.aggregateSeq(operation.aggregateId) }
        case "facts.slice":
          return readExactFactSlice(evidenceReader, reader, operation)
        case "facts.page": {
          if (!boundedProjectStatePage(operation.maxRows, operation.maxBytes)) return { kind: "refused", reason: "invalid" }
          const evidence = pageFoldEvidence(reader, operation.query, operation.evidence)
          const upperPosition = operation.upperPosition ?? reader.currentPosition()
          const bounds = pageReadQuery(operation.query, upperPosition, operation.afterPosition ?? 0, operation.maxRows)
          // Keep an idle replay as cheap as a position capture inside this request.
          // A tool-use id filter can examine a whole history for one match, so
          // its page ends at the facts it examined and the reader asks on.
          const examined = upperPosition > bounds.after ? reader.examinedThrough(bounds.query, MAX_STATE_PAGE_EXAMINED_ROWS) : undefined
          const query = examined === undefined ? bounds.query : { ...bounds.query, beforePosition: examined + 1 }
          const facts = upperPosition <= bounds.after ? [] : (await evidenceReader.readSlice(query, operation.tolerant)).facts
          const page: (StoredFact | CorruptEventRowError)[] = []
          const contentRows: ProjectStateContentRow[] = []
          let encodedBytes = 0
          for (const fact of facts) {
            if (page.length >= bounds.rows) break
            const bytes = pack(encodeProjectStateFact(fact)).byteLength
            // A page always takes its first fact, also one larger than the
            // budget, so no stored fact stops a read (ARCH-SUBSTRATE-049).
            if (page.length > 0 && encodedBytes + bytes > operation.maxBytes) break
            const content = operation.content === "deferred" ? { rows: [], encodedBytes: 0, complete: true } :
              await inlineFactContent(reader, [fact], operation.maxRows - contentRows.length, Math.max(0, operation.maxBytes - encodedBytes - bytes))
            if (!content.complete && page.length > 0) break
            page.push(fact)
            contentRows.push(...content.rows)
            encodedBytes += bytes + content.encodedBytes
            if (!content.complete) break
          }
          const continuationPosition = facts.length > page.length ? (page.at(-1)?.position ?? bounds.after) : examined ?? null
          return { kind: "facts", facts: page, contentRows, upperPosition, continuationPosition, encodedBytes, ...evidence }
        }
        case "content.stage": {
          const result = await ports.appendWriteItem(staged({ sessionId: operation.sessionId, events: [], sessionContentNodes: operation.nodes }))
          if (result.kind !== "stored") throw new Error("session content staging returned a sequence conflict")
          return { kind: "ok" }
        }
        case "content.proven":
          return { kind: "content.proven", sha256s: reader.provenContentNodes(operation.sessionId, operation.sha256s) }
        case "maintenance.live-stagers": {
          const open = await ports.sweepableContentOpen()
          return { kind: "live-stagers", live: open === null ? null : { open, generations: [...generations.values()] } }
        }
        case "content.page":
        case "content.node":
        case "content.range":
          return readProjectStateContent(reader, operation)
        case "append":
          return { kind: "stored", settlements: await settleItems([staged(operation.item)], appendAndPublishAdmission) }
        case "session.control":
          await ports.settleRecovery(sessionsWrittenBy(operation.command))
          return { kind: "session-result", result: await ports.sessions.request(operation.command) }
        case "history.correct":
          await ports.settleRecovery([operation.sessionId])
          return { kind: "history-correction", outcome: await ports.historyCorrection.corrected(operation.conversationId, operation.sessionId) }
        case "append.batch":
          return { kind: "stored", settlements: await settleItems(operation.items.map(staged), appendAndPublishAdmission) }
        case "maintenance.prune":
          return { kind: "maintenance", affected: await ports.pruneSupersededEvents(operation.aggregateId, operation.eventType) }
        case "maintenance.prune-keyed":
          return { kind: "maintenance", affected: await ports.pruneSupersededKeyedEvents(operation.aggregateId, operation.eventType, operation.payloadKey) }
        case "generation.admit": {
          const current = generations.get(operation.projectId)
          if (current !== undefined && current !== operation.generation) return { kind: "refused", reason: "stale-generation" }
          const key = generationKey(operation.projectId, operation.generation)
          if (closed.has(key)) return { kind: "refused", reason: "closed-generation" }
          if (pendingRecovery.has(operation.projectId)) return { kind: "refused", reason: "unsafe-recovery", message: "Previous executor recovery has not settled" }
          generations.set(operation.projectId, operation.generation)
          return { kind: "ok" }
        }
        case "generation.close": {
          const refusal = generationRefusal(generations, closed, operation.projectId, operation.generation)
          if (refusal) return refusal
          closed.add(generationKey(operation.projectId, operation.generation))
          generations.delete(operation.projectId)
          pendingRecovery.set(operation.projectId, operation.generation)
          return { kind: "ok" }
        }
        case "generation.recover":
          return recoverGeneration(operation)
      }
    } catch (error) {
      return { kind: "failed", error: error instanceof Error ? error : new Error(errorMessage(error)) }
    }
  }
  scheduleRepairs()
  let closing: Promise<void> | undefined
  return {
    enqueue(lane: ProjectStateLane, operation: ProjectStateOperation, admission: ProjectStateAdmission, onServed?: QueueEntry["onServed"]) {
      return scheduler.enqueue(lane, operation, admission, onServed)
    },
    close(): Promise<void> {
      closing ??= scheduler.close().then(async () => {
        notificationFailures.end()
        unsubscribeSessions()
        try {
          await ports.close()
        } finally {
          unsubscribeStored()
        }
      })
      return closing
    },
  }
}

/** A start that fails is reported as the Worker's close, with its error.
 *  Bun gives the parent of an uncaught Worker exception only a formatted
 *  source excerpt, so a failure left to throw reaches the person as a code
 *  frame instead of its cause. */
export async function runProjectStateWorker(worker: WorkerSelf, init: ProjectStateWorkerInit): Promise<void> {
  let service: Awaited<ReturnType<typeof createWorkerProjectStateService>>
  try {
    await Log.init({ dir: init.directories.projectRoot })
    service = await createWorkerProjectStateService(init)
  } catch (error) {
    init.port.close()
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    worker.postMessage(encodeProjectStateClosed(error))
    return
  }
  serveProjectStatePort(init.port, service)
  worker.addEventListener("message", (event) => {
    if (typeof event.data === "object" && event.data !== null && "flywheel" in event.data && event.data.flywheel === "state.close") {
      void service.close().then(
        () => encodeProjectStateClosed(null),
        (error: unknown) => encodeProjectStateClosed(error),
      ).then(async (closed) => {
        await Log.closeGlobal()
        init.port.close()
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
        worker.postMessage(closed)
      })
    }
  })
}

/** Queues each request that arrives on `port` on the lane it names, in the
 *  order the port delivers them, and answers each on the same port. A frame
 *  that does not decode, or whose operation does not belong to its lane, is
 *  dropped unanswered. */
export function serveProjectStatePort(port: MessagePort, service: Pick<ReturnType<typeof createProjectStateService>, "enqueue">): void {
  port.addEventListener("message", (event) => {
    const request = decodeProjectStateRequest(event.data)
    if (!request) return
    const { lane } = request
    let timing = { queueWaitMs: 0, serviceMs: 0 }
    void service.enqueue(lane, request.operation, { bytes: event.data.byteLength, units: operationUnits(request.operation) }, served => { timing = served }).then((served) => {
      const response: ProjectStateResponse = { id: request.id, ...served }
      // One outbound FIFO orders all commit notifications before their acknowledgements.
      try {
        const encodeStartedAt = performance.now()
        const encoded = encodeProjectStateResponse(response)
        const encodeMs = durationMs(encodeStartedAt)
        DebugLog.record({ type: "runtime.state.operation", payload: {
          operation: request.operation.kind === "execution.operation" ? request.operation.operation.kind : request.operation.kind,
          lane, ...timing, encodeMs, responseBytes: encoded.byteLength, outcome: served.result.kind,
        } })
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
        port.postMessage(encoded, [encoded.buffer])
      } catch (error) {
        throw new Error(`project state ${request.operation.kind} response failed: ${errorMessage(error)}`, { cause: error })
      }
    })
  })
  port.start()
}

async function createWorkerProjectStateService(init: ProjectStateWorkerInit) {
  const report = (reached: StartupReached): void => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
    init.port.postMessage(encodeProjectStateStartupStep(reached))
  }
  let prepared: WorkspaceStatePreparation | undefined
  let runtime: LocalEventStoreRuntime | undefined
  let foldCache: ProjectionFoldCache | undefined
  let phase = "workspace preparation"
  try {
    report({ step: "workspace-state" })
    prepared = prepareWorkspaceState(init.directories, report)
    phase = "event store runtime"
    report({ step: "event-store" })
    const composition = projectStateComposition({ directories: init.directories, dbFile: prepared.dbFile, executionCwd: init.executionCwd })
    const readCounter = createStoreReadCounter()
    runtime = ManagedRuntime.make(EventStoreLive(prepared.dbFile, composition.readSurface, readCounter))
    // This Worker owns the primary connection, so it serves executors from
    // the synchronous store and hands its own owners the async view of it.
    const store = await runtime.runPromise(LocalEventStoreService)
    const reader: EventStoreReadSurface = store
    const projectionReader = await runtime.runPromise(EventReaderService)
    // Recovery folds the same conversations and tool histories that the
    // executor folds, so both placements share their versioned pages. The
    // file opens on its first use, so this adds nothing to the start.
    foldCache = openProjectionFoldCache(resolveProjectionFoldCacheDbFile(init.directories.projectRoot), runningFoldCodeIdentity())
    attachProjectionFoldCache([projectionReader], foldCache, "state")
    const ownedFoldCache = foldCache
    const writerLane = await runtime.runPromise(EventStoreWriterLaneService)
    const writer = await runtime.runPromise(EventStoreWriterService)
    phase = "session manager"
    report({ step: "sessions" })
    const ownedRuntime = runtime
    const ownedPreparation = prepared
    const owners = composition.compose(projectionReader, writer)
    const { gate } = owners
    // This Worker is the store's state authority, so it owns the history
    // correction that its own fork and every client's turn context wait for.
    const historyCorrection = createHistoryCorrection({ dbFile: prepared.dbFile, store: projectionReader, writer })
    registerHistoryCorrection(projectionReader, historyCorrection)
    // A process that opens the store claims what the last process left before
    // anything else writes: a session still marked active whose owner is gone
    // was left by an exit. The claim reads no history. Each claimed
    // session recovers before its next write and in the background after
    // clients connect, so no start waits for a recovery (ARCH-SUBSTRATE-032).
    phase = "abandoned session recovery"
    report({ step: "interrupted-sessions" })
    gate.owe((await owners.open(init.continues)).owed)
    writerLane.admitWritesThrough(gate.admission)
    const promptTextWriter = async () => (await import("../../../workspace-state/migrations/shared-prompt-text.js")).sharedPromptTextWriter(ownedPreparation.dbFile)
    const readReport = reportStoreReads({ counter: readCounter, reader: projectionReader, role: "state", projectRoot: init.directories.projectRoot })
    return createProjectStateService({
      reader,
      recover: async () => { gate.owe((await owners.claim(true)).owed) },
      owedRecoveries: gate.owed,
      settleRecovery: gate.settle,
      appendWriteItem: (item) => gate.append(item, writerLane.appendWriteItem),
      pruneSupersededEvents: (...args) => store.pruneSupersededEvents(...args),
      pruneSupersededKeyedEvents: (...args) => store.pruneSupersededKeyedEvents(...args),
      // Each step opens its own handle on this thread. Operations run one at a
      // time here and the writer lane commits synchronously, so the handle
      // never waits on this Worker's own writes. The module loads on the first
      // step, after readiness, so it adds nothing to this Worker's start.
      eraseDeletedSessionsStep: async (sessionIds) => (await import("../../../session/persistence/storage/deleted-session-erase.js")).eraseDeletedSessionsStep(ownedPreparation.dbFile, sessionIds),
      pruneSupersededStep: async (eventType, positions) => (await import("../../../session/persistence/storage/event-store-maintenance.js")).deleteSupersededStep(ownedPreparation.dbFile, { eventType, positions }),
      incrementalVacuumStep: async (pages) => (await import("../../../session/persistence/storage/event-store-maintenance.js")).incrementalVacuumStep(ownedPreparation.dbFile, pages),
      sweepableContentOpen: async () => (await import("../../../session/persistence/storage/staged-content-sweep.js"))
        .admitStagedContentSweep(ownedPreparation.dbFile, ownedPreparation.generation.ifSoleOwner) ? store.openId : null,
      removeStagedContentStep: async (nodes) => (await import("../../../session/persistence/storage/staged-content-sweep.js")).removeStagedContentStep(ownedPreparation.dbFile, nodes),
      sharePromptText: {
        rewrite: async (positions) => (await promptTextWriter()).rewrite(positions),
        settle: async (examined) => (await promptTextWriter()).settle(examined),
      },
      sessions: owners.sessions,
      historyCorrection,
      onStored: store.onStored,
      notifyStored: (events) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
        init.port.postMessage(encodeProjectStateStored(events))
      },
      notifySessionChange: (change) => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
        init.port.postMessage(encodeProjectStateSessionChange(change))
      },
      close: async () => {
        await readReport.close()
        // Closed before the store, so no fold is saved while the store shuts down.
        await ownedFoldCache.close()
        try {
          const drained = await writerLane.dispose()
          if (drained.kind === "failed") throw new Error(`event-store writer lane drain failed: ${drained.error.message}`)
        } finally {
          try {
            await ownedRuntime.dispose()
          } finally {
            ownedPreparation.generation.release()
          }
        }
      },
    })
  } catch (error) {
    try {
      await runtime?.dispose()
    } finally {
      prepared?.generation.release()
    }
    throw new Error(`project state ${phase} failed: ${errorMessage(error)}`, { cause: error })
  }
}

async function readExactFactSlice(
  reader: AsyncEventStateReadSurface,
  storage: EventStoreReadSurface,
  operation: Extract<ProjectStateOperation, { kind: "facts.slice" }>,
): Promise<ProjectStateResult> {
  if (!boundedProjectStateSlice(operation.query, operation.maxRows, operation.maxBytes)) return { kind: "refused", reason: "invalid" }
  const facts = (await reader.readSlice(operation.query, operation.tolerant)).facts
  // A query for one fact always receives it, also when the fact is larger
  // than the budget (ARCH-SUBSTRATE-049). A slice of several facts is exact,
  // so one past its budget refuses rather than lose a fact.
  const singleton = operation.query.limit === 1 || operation.query.positions?.length === 1
  const slice: (StoredFact | CorruptEventRowError)[] = []
  let encodedBytes = 0
  for (const fact of facts) {
    const bytes = pack(encodeProjectStateFact(fact)).byteLength
    if (!singleton && encodedBytes + bytes > operation.maxBytes) {
      if (slice.length === 0) return { kind: "refused", reason: "oversize" }
      return { kind: "refused", reason: "oversize", message: "Exact fact slice exceeds its response budget" }
    }
    slice.push(fact)
    encodedBytes += bytes
  }
  const content = await inlineFactContent(storage, slice, operation.maxRows, Math.max(0, operation.maxBytes - encodedBytes))
  return { kind: "fact-slice", facts: slice, contentRows: content.rows, encodedBytes: encodedBytes + content.encodedBytes }
}

async function inlineFactContent(reader: EventStoreReadSurface, facts: readonly (StoredFact | CorruptEventRowError)[], maxRows: number, maxBytes: number) {
  const references = projectStateFactReferences(facts)
  if (references.length === 0) return { rows: [], encodedBytes: 0, complete: true }
  // A single fact can reference more content than one frame holds. Its
  // remaining references use content.page rather than refusing a valid fact.
  if (maxRows === 0 || maxBytes === 0) return { rows: [], encodedBytes: 0, complete: false }
  const content = await readProjectStateContent(reader, { kind: "content.page", references, maxRows, maxBytes })
  if (content.kind === "content") return { rows: content.rows, encodedBytes: content.encodedBytes, complete: content.continuationOffset === null }
  if (content.kind === "refused" && content.reason === "oversize") return { rows: [], encodedBytes: 0, complete: false }
  throw new Error("invalid inline fact content result")
}

async function settleItems(
  items: readonly EventStoreWriteItem[],
  appendWriteItem: (item: EventStoreWriteItem) => Promise<ProjectStateSettlement>,
): Promise<ProjectStateSettlement[]> {
  const settlements: ProjectStateSettlement[] = []
  for (const item of items) {
    try {
      settlements.push(await appendWriteItem(item))
    } catch (error) {
      if (!(error instanceof InFlightSwapConflictError)) throw error
      settlements.push({ kind: "rejected", error })
    }
  }
  return settlements
}

/** The fold evidence that a page asks for. It is read before the page's
 *  facts, so a rewrite between the two shows as a changed generation at the
 *  next evidence read. */
function pageFoldEvidence(reader: Pick<EventStoreReadSurface, "foldEvidence">, query: FactQuery, request: FoldEvidenceRequest | undefined) {
  return request ? { foldEvidence: reader.foldEvidence(query, request.anchorAt) } : {}
}

type UpkeepStep = Extract<ProjectStateControlOperation, { kind: "maintenance.erase-deleted" | "maintenance.prune-superseded" | "maintenance.incremental-vacuum" | "maintenance.remove-staged" | "maintenance.share-text" | "maintenance.share-text-settle" }>

function isUpkeepStep(operation: { readonly kind: string }): operation is UpkeepStep {
  return operation.kind === "maintenance.erase-deleted" || operation.kind === "maintenance.prune-superseded" || operation.kind === "maintenance.incremental-vacuum"
    || operation.kind === "maintenance.remove-staged" || operation.kind === "maintenance.share-text" || operation.kind === "maintenance.share-text-settle"
}

/** One bounded step of store upkeep, which the store's writer runs for idle
 *  reclaim. */
async function upkeepStep(ports: ProjectStateServicePorts, operation: UpkeepStep): Promise<ProjectStateResult> {
  switch (operation.kind) {
    case "maintenance.erase-deleted": return { kind: "maintenance", affected: await ports.eraseDeletedSessionsStep(operation.sessionIds) }
    case "maintenance.prune-superseded": return { kind: "maintenance", affected: await ports.pruneSupersededStep(operation.eventType, operation.positions) }
    case "maintenance.incremental-vacuum": return { kind: "maintenance", affected: await ports.incrementalVacuumStep(operation.pages) }
    case "maintenance.remove-staged": return { kind: "content-removed", removed: await ports.removeStagedContentStep(operation.nodes) }
    case "maintenance.share-text": return { kind: "facts-rewritten", rewritten: await ports.sharePromptText.rewrite(operation.positions) }
    case "maintenance.share-text-settle": return { kind: "pass-settled", settled: await ports.sharePromptText.settle(operation.examined) }
  }
}

function generationKey(projectId: string, generation: number): string {
  return `${projectId}:${generation}`
}

function generationRefusal(
  generations: ReadonlyMap<string, number>,
  closed: ReadonlySet<string>,
  projectId: string,
  generation: number,
): ProjectStateResult | undefined {
  if (closed.has(generationKey(projectId, generation))) return { kind: "refused", reason: "closed-generation" }
  if (generations.get(projectId) !== generation) return { kind: "refused", reason: "stale-generation" }
  return undefined
}
