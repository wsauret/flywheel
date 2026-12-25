import type { StartupReached } from "../../../../protocol/runtime/startup-steps.js"
import { ManagedRuntime } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js"
import { CorruptEventRowError, InFlightSwapConflictError, type EventStoreReadSurface, type EventStoreWriteItem, type GuardedAppendResult, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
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
import { catalogSessionKinds } from "../../../session/metadata/session-metadata-projection.js"
import { reportStoreReads } from "../../../session/persistence/storage/store-read-totals.js"
import type { ProjectStateSessionsService } from "../project-state-sessions.js"
import { projectStateComposition } from "./project-state-recovery.js"
import { recoveryOwnersOf } from "./session-recovery-gate.js"
import { createHistoryCorrection, registerHistoryCorrection, type HistoryCorrection } from "../../../session/conversation/tree/conversation-history-correction-pass.js"
import {
  degradedStoredFact,
  encodeProjectStateSessionChange,
  encodeProjectStateStored,
  encodeProjectStateStartupStep,
  type ProjectStateResult,
  type ProjectStateServed,
  type ProjectStateSettlement,
  type ProjectStateWorkerInit,
} from "../project-state-protocol.js"
import { isProjectStateRead, sessionsWrittenBy, type ProjectStateControlOperation, type ProjectStateOperation } from "../project-state-operation.js"
import type { WorkerSelf } from "../../../../infra/process/workers/bun-worker-rpc.js"
import { CAPACITY_WAIT_IN_FLIGHT_KIND } from "../../../session/control/capacity-wait-cell.js"
import { createProjectStateScheduler, runProjectStatePort } from "./project-state-port.js"
import { createProjectStateReads } from "./project-state-reads.js"
import { commandFolds, prepareCommandFolds, type CommandFold } from "./command-folds.js"
import { boundFact } from "../../../session/history/bounded-evidence.js"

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
  /** The held folds that `sessions` and the repairs replay, to prepare after the first answer. */
  commandFolds(): AsyncIterable<CommandFold>
  /** The one owner of this store's conversation corrections (ARCH-SUBSTRATE-048). */
  readonly historyCorrection: HistoryCorrection
  notifySessionChange(change: SessionMetadataChange): void
  onStored(listener: (events: readonly StoredFact[]) => void): () => void
  notifyStored(events: readonly StoredFact[]): void
  close(): Promise<void>
}

/** Owns admitted operations and closes its injected state ports only after they settle. */
export function createProjectStateService(ports: ProjectStateServicePorts) {
  const read = createProjectStateReads(ports.reader)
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
      if (isProjectStateRead(operation)) return await read(operation)
      switch (operation.kind) {
        case "position.capture":
          return { kind: "position", position: reader.currentPosition() }
        case "in-flight.profile":
          return { kind: "in-flight.profile", keys: reader.inFlightProfileKeys(operation.inFlightKind, operation.profileId) }
        case "aggregate.sequence":
          // A sequence read guards a later write: see settlingGuardReads.
          await ports.settleRecovery(recoveryOwnersOf(operation.aggregateId))
          return { kind: "sequence", sequence: reader.aggregateSeq(operation.aggregateId) }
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
  const answered = Promise.withResolvers<void>()
  const prepared = answered.promise.then(() => prepareCommandFolds(ports.commandFolds(), scheduler.whileIdle))
  let closing: Promise<void> | undefined
  return {
    /** Settles when the preparation of the command folds ends, at the latest
     *  before the close of the state ports. Never rejects. */
    prepared,
    enqueue(...request: Parameters<typeof scheduler.enqueue>): Promise<ProjectStateServed> {
      const served = scheduler.enqueue(...request)
      void served.then(() => { answered.resolve() })
      return served
    },
    close(): Promise<void> {
      closing ??= scheduler.close().then(async () => {
        // A service that no request reached ends its preparation here, before the first step.
        answered.resolve()
        await prepared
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

export function runProjectStateWorker(worker: WorkerSelf, init: ProjectStateWorkerInit): Promise<void> {
  return runProjectStatePort(worker, { port: init.port, logBase: init.directories.projectRoot, role: "state" }, () => createWorkerProjectStateService(init))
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
    const readReport = reportStoreReads({
      counter: readCounter,
      // A replay of the cold catalog here runs outside the queue, and a step
      // that needs the same fold would hold the queue until that replay ends.
      sessionKinds: async () => {
        await service.prepared
        return catalogSessionKinds(projectionReader)
      },
      role: "state",
      projectRoot: init.directories.projectRoot,
    })
    const service = createProjectStateService({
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
      commandFolds: () => commandFolds(projectionReader),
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
    return service
  } catch (error) {
    try {
      await runtime?.dispose()
    } finally {
      prepared?.generation.release()
    }
    throw new Error(`project state ${phase} failed: ${errorMessage(error)}`, { cause: error })
  }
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
