import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { Schema } from "effect"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import type { LauncherContext } from "../../../../infra/process-supervisor.js"
import type { PersistentProcessManager } from "../../../../infra/supervision/persistent/persistent-process-manager.js"
import { createProcessTemporaryDirectory, removeProcessTemporaryDirectory } from "../../../../infra/process/process-temporary-directory.js"
import type { NotificationEpisodeInput } from "../../../../infra/substrate/events/notification-episode.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import type { LoginShellPath } from "../../../../infra/environment/login-shell-path.js"
import { startupTrace } from "../../../../infra/diagnostics/startup-trace.js"
import { createStartupTimeline } from "../../../../infra/diagnostics/startup-timeline.js"
import { AuthProfileManager } from "../../../auth/auth-profile-manager.js"
import { createRuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { persistentProcessPolicy } from "../../../config/policy/persistent-process-policy.js"
import { installedModules } from "../../../module-contract/module-catalog.js"
import { composeRealmModuleSnapshot } from "../../../module-contract/module-composition.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"
import { allCommandHandoversAsync } from "../../../session/command-handover.js"
import { listOwedWork } from "../../../session/control/owed-work.js"
import { resolveWorkflowInterrupt } from "../../../session/control/messaging/workflow-addressing.js"
import type { ProjectWakeResult } from "./project-wakes.js"
import { createProjectControlClient } from "./project-control-client.js"
import { createOutputWatches } from "./output-watches.js"
import { ProjectExecutionChannelDetached, ProjectExecutionStopping } from "../../executor/project-execution-channel.js"
import { createProjectExecutorClient } from "../../executor/project-executor-client.js"
import type { ProcessorAdmission } from "../../executor/processor-governor.js"
import { createProjectExecutorGenerations, executionAskerOf, readAskerOf, type ProjectExecutorGeneration } from "../../executor/project-executor-generations.js"
import { spawnProjectStateWorker } from "../../project-state/project-state-worker-spawner.js"
import type { ProjectStateStandby } from "../../project-state/project-state-standby.js"
import { createModuleTransports } from "../../executor/execution/module-transports.js"
import { createNotifySeam } from "../../executor/execution/module-service-host.js"
import type { RuntimeUnreadChatsSnapshotResult } from "../../../../protocol/session/unread-protocol-types.js"
import { composeAccountProjectModuleServices, type AccountModules, type AccountProjectModuleServices } from "./account-module-services.js"
import { composeAccountModuleProtocolRuntimes } from "../../module-protocol-host.js"
import { containNotifyFailures } from "../../executor/execution/contained-notify.js"
import { createRuntimeUiBus } from "../../projections/runtime-ui-bus.js"
import { runtimeReadAnchor } from "../../projections/runtime-ui-patch-sequencer.js"
import { runningDisplayBuildId } from "../../../../infra/update/distribution/running-build.js"
import { createRuntimeOwnership } from "../../runtime/runtime-ownership.js"
import { runRuntimeShutdownBarrier } from "../../runtime/runtime-shutdown.js"
import { createRuntimeBackgroundLane, serveRuntimeBackgroundQuery } from "../../background/runtime-background-lane.js"
import type { MaintenanceQueue } from "../../background/runtime-maintenance-owner.js"
import { createIdleStoreReclaim, IDLE_RECLAIM_INTERVAL_MS } from "./idle-store-reclaim.js"
import { createProjectStorage, type StorageReclaimHost } from "./project-storage.js"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { sessionDeletionFactTypes } from "../../../session/persistence/storage/deleted-session-erase.js"
import { serveProjectStateChannel } from "../../project-state/project-state-channel.js"
import { createMessagePortProcessEndpoint } from "../../../../infra/process/channels/internal-process-channel.js"
import type { RuntimeBackgroundClient } from "../../background/worker-background-client.js"
import type { FrontendEvent, FrontendMutation, MutationResult, RuntimeChatDefault, RuntimeQuery, RuntimeQueryOptions, RuntimeQueryResult } from "../../../../protocol/runtime/app-service-types.js"
import type { StartupReached } from "../../../../protocol/runtime/startup-steps.js"
import type { ReplacementBlocker, ReplacementBlockerReason, ReplacementState } from "../../executor/replacement-blockers.js"
import type { SessionHoldGrace } from "./session-holds.js"
import type { ClientPlaces } from "../../projections/client-places.js"
import type { SettledControlUiAssetState } from "../web-serving/control-ui-assets.js"
import type { ProjectControlExecutor, ProjectServiceState, ProjectUpdates } from "./project-control-client.js"
import type { BuildProof } from "../../../update/build-fallback.js"
import type { RuntimeFaultReporter } from "../../executor/runtime-fault-reporting.js"
import { createSessionAutoDelete } from "./session-auto-delete.js"
import { PROJECT_CLOSING } from "./project-control-interrupt.js"
import type { ProjectTaskRequest } from "../../../module-contract/module-project-task.js"

/** A fresh idle report is valid only if no work was admitted during the read.
 *  Reserve the idle interval through the durable decision and shutdown. */
export function createReleaseAdmission() {
  let revision = 0
  let active = 0
  let reserved = false
  return {
    enter(): Disposable {
      if (reserved) throw new Error(PROJECT_CLOSING)
      revision++
      active++
      return { [Symbol.dispose]() { active-- } }
    },
    async reserve(idle: () => Promise<boolean>): Promise<(() => void) | undefined> {
      const before = revision
      if (active || !await idle() || revision !== before) return undefined
      reserved = true
      return () => { reserved = false }
    },
  }
}

/** What a project's store saved for an executor to take up: work that an
 *  exit cut, and commands that an earlier build handed over. */
interface ProjectSavedWork {
  readonly cut: boolean
  readonly commands: boolean
}

/** Carry only the next eligible start across opens. A sleeping project owns
 *  neither a timer nor a reference to its previous composition. */
export function createProjectIdleReclaim(projectId: ProjectId, deadlines: Map<ProjectId, number> | undefined,
  options: Parameters<typeof createIdleStoreReclaim>[0]) {
  const reclaim = createIdleStoreReclaim({
    ...options,
    start() {
      deadlines?.set(projectId, Date.now() + IDLE_RECLAIM_INTERVAL_MS)
      return options.start()
    },
  })
  let delay: ReturnType<typeof setTimeout> | undefined
  let first = true
  return {
    ...reclaim,
    check() {
      if (delay) return
      if (first) {
        first = false
        const remaining = (deadlines?.get(projectId) ?? 0) - Date.now()
        if (remaining > 0) {
          delay = setTimeout(() => {
            delay = undefined
            reclaim.check()
          }, remaining)
          delay.unref()
          return
        }
      }
      reclaim.check()
    },
    deletionStored() {
      deadlines?.delete(projectId)
      clearTimeout(delay)
      delay = undefined
      reclaim.deletionStored()
    },
    dispose() {
      // Withdrawing startup maintenance can settle it after this disposal.
      first = false
      clearTimeout(delay)
      return reclaim.dispose()
    },
  }
}

export interface ProjectControlRuntimeOptions {
  readonly idleReclaimDeadlines?: Map<ProjectId, number>
  readonly reportFault?: RuntimeFaultReporter
  readonly readServiceFaultReport?: () => string | undefined
  readonly onStartupStep?: (reached: StartupReached) => void
  /** Names the project in every diagnostic record of this open. */
  readonly projectId: ProjectId
  readonly directories: StartupDirectories
  readonly launcher: LauncherContext
  readonly persistentProcesses: PersistentProcessManager
  readonly allowPersistentProcesses: boolean
  readonly workerUrl: string
  /** The account service's pre-started state Worker, which the first open takes. */
  readonly stateStandby?: Pick<ProjectStateStandby, "take">
  readonly createBackgroundClient: () => RuntimeBackgroundClient
  readonly registry: AccountProjectRegistry
  readonly version: string
  /** An account service opened the project last and did not close it with
   *  nothing left to do, so the work that its exit cut is continued. */
  readonly continues?: boolean
  /** Told, before the state Worker closes, what the project's store still
   *  holds, which the next service opens the project for. */
  readonly onSavedWork?: (saved: ProjectSavedWork) => void
  /** Acquisition stays real; tests can hold a private endpoint before it accepts execution. */
  readonly listen?: Parameters<typeof createProjectExecutorClient>[0]["listen"]
  /** The period each executor generation sends its heartbeat in and the
   *  account counts missed heartbeats in. The production period applies when
   *  absent; tests shorten it, and with it the wedge bound of thirty periods. */
  readonly executorHeartbeatIntervalMs?: number
  /** The account's replacement owner, as this project reaches it: the state
   *  every executor generation is told, and the report that its blockers may
   *  have changed. Absent in a composition no account serves. */
  readonly replacement?: {
    readonly state: () => ReplacementState
    readonly changed: () => void
  }
  /** Whether a client holds the project now: the account's surface
   *  registrations, which each executor stop sends, so that the stop keeps
   *  or removes the project's empty chats (ARCH-RUNTIME-024, PI-INTERACTION-075). */
  readonly clientsHold: () => boolean
  /** The account's part in the grace of the session holds of a client
   *  connection that ended (ARCH-RUNTIME-023, PI-REMOTE-013). */
  readonly sessionHolds: SessionHoldGrace
  /** The account's one web client resolution, for the module services that
   *  serve the client beyond the account socket. Absent in a composition no
   *  account serves. */
  readonly webClient?: () => Promise<SettledControlUiAssetState>
  /** The account's known projects, which this project hands to its module services. */
  readonly projectStates: AccountProjectModuleServices["projectStates"]
  /** The account's module services, which this project hands to its own
   *  module services. Absent in a composition no account serves. */
  readonly accountModules?: AccountModules
  /** The account's update coordinator, whose one view this project serves. */
  readonly updates: ProjectUpdates
  /** The account service's report about itself, which this project serves. */
  readonly service: ProjectServiceState
  /** The account's login shell PATH, which every executor generation is told. */
  readonly loginShellPath: Pick<LoginShellPath, "watch" | "current" | "request">
  /** The account's one processor admission, which every executor generation
   *  of this project joins (ARCH-TOOLS-051). */
  readonly processorAdmission: ProcessorAdmission
  /** The account's wakes of this project (ARCH-SESSIONS-039). Absent in a
   *  composition no account serves. */
  readonly wakes?: {
    /** Asks for the continuation of the project's saved work now. */
    readonly wake: () => void
    /** The earliest continue time of the project's capacity waits, or null
     *  for none, as an executor reported it; resolves once the account
     *  store holds it. */
    readonly report: (at: number | null, source?: string) => Promise<void>
    /** A generation ended while the project stays open: the account arms
     *  the wake it holds for the project again, at once when it is due. */
    readonly rearm: () => void
  }
  /** The account's startup maintenance, which runs this project's job once
   *  its foreground is ready. */
  readonly maintenance: Pick<MaintenanceQueue, "project">
  /** The account's half of the Reclaim storage command. Absent in a
   *  composition no account serves. */
  readonly storageReclaim?: StorageReclaimHost
  /** The fallback of the account service's build, which every executor
   *  generation of this project tells whether it opened. Absent in a
   *  composition no account serves. */
  readonly buildProof?: BuildProof
}

/** Account-side ownership of the state Worker, public facade, module services, and background executor.
 * Resolves on state readiness. No execution composition is imported or constructed on this event loop. */
export async function createProjectControlRuntime(options: ProjectControlRuntimeOptions) {
  const { directories, projectId } = options
  const project = options.registry.entry(projectId)
  const timeline = createStartupTimeline({
    owner: "project-control",
    context: { projectId, projectRoot: directories.projectRoot, pid: String(process.pid) },
    stages: ["state-spawn", "state-ready", "modules", "facade", "executor-ready"],
  })
  let endStage: ((outcome?: "ready" | "failed" | "incomplete") => void) | undefined
  // The executor client's records name the project by this same id, so one
  // filter finds the account's control of a project and its executors' records.
  const log = Log.create({ service: "project-control-runtime" }).with({ projectId })
  const scope = createRuntimeOwnership((error) => log.error("project control rollback failed", { error: errorMessage(error) }))
  try {
    const config = scope.own("config", await createRuntimeConfigOwner({ userDataRoot: directories.userDataRoot, project: directories }), (owner) => owner.dispose())
    // The public bus: every client holds what it last received or read, so an
    // equal whole-value repeat carries nothing and is not published.
    const bus = scope.own("bus", createRuntimeUiBus({ publishOnChange: true }), (owner) => owner.clear())
    const history = scope.own("history", createRuntimeBackgroundLane(directories.projectRoot, {
      createClient: options.createBackgroundClient,
    }), (owner) => owner.dispose())
    endStage = timeline.begin("state-spawn")
    options.onStartupStep?.({ step: "state-worker" })
    const stateOwner = spawnProjectStateWorker(directories, directories.executionCwd, options.workerUrl, options.onStartupStep, options.stateStandby, options.continues)
    const state = scope.own("state", stateOwner.acquire(), async (owner) => {
      // Every other writer has settled, so this is what the project leaves.
      options.onSavedWork?.(await readSavedWork())
      await owner.close()
    })
    endStage()
    /** What the store holds. What cannot be read counts as held. */
    const readSavedWork = async (): Promise<ProjectSavedWork> => {
      try {
        const { owed, unread } = await listOwedWork(state, state.sessions.settleRecovery)
        return { cut: owed.length + unread.length > 0, commands: (await allCommandHandoversAsync(state)).length > 0 }
      } catch (error) {
        log.warn("the project's saved work could not be read; the project counts as holding some", { error: errorMessage(error) })
        return { cut: true, commands: true }
      }
    }
    // The job's writes reach this project's state Worker through the account,
    // as the account's own writes do, so the store keeps one writer.
    const serveState = (port: MessagePort) => serveProjectStateChannel(state, createMessagePortProcessEndpoint({ port, decode: (value) => value }), { kind: "maintenance", projectId })
    const storage = createProjectStorage(resolveEventStoreDbFile(directories.stateDir), options.storageReclaim)
    const maintenance = scope.own("maintenance", options.maintenance.project({
      kind: "startup", projectId, directories, serveState, onUsage: storage.report,
    }), (job) => job.withdraw())
    // Armed once the startup job has settled, so idle reclaim never runs
    // before the store's startup upkeep.
    let idleReclaimArmed = false
    // Each run searches the facts written since the runs before it,
    // so its cost follows the change, not the store's whole history.
    const searchedThrough: { [search: string]: number } = {}
    let lastClientAction = Date.now()
    const idleReclaim = scope.own("idle-reclaim", createProjectIdleReclaim(projectId, options.idleReclaimDeadlines, {
      blockers: () => runtimeBlockers(),
      lastClientAction: () => lastClientAction,
      convert: () => storage.convertOlderStore(),
      start: () => {
        let finished = false
        const job = options.maintenance.project({
          kind: "idle-reclaim", projectId, directories, serveState, onUsage: storage.report, onFinished: () => { finished = true },
          searchedThrough: { ...searchedThrough }, onSearched: (search, through) => { searchedThrough[search] = through },
        })
        job.admit()
        return { settled: job.settled.then(() => finished), withdraw: () => job.withdraw() }
      },
    }), (owner) => owner.dispose())
    const checkIdleReclaim = (): void => { if (idleReclaimArmed) idleReclaim.check() }
    // Every deletion commits through this state client's store, whoever asked
    // for it. One stored before the first check is covered by the first run.
    const deletionTypes: ReadonlySet<string> = new Set(sessionDeletionFactTypes())
    scope.own("idle-reclaim-facts", state.onStored((facts) => {
      if (idleReclaimArmed) idleReclaim.factsStored()
      if (!facts.some((fact) => deletionTypes.has(fact.type))) return
      if (idleReclaimArmed) idleReclaim.deletionStored()
      else options.idleReclaimDeadlines?.delete(projectId)
    }), (stop) => stop())
    const selection = () => composeRealmModuleSnapshot({ moduleIds: config.snapshot().config.modules })
    const enabled = () => selection().enabledModuleIds
    const failures: unknown[] = []
    const writes = new Set<Promise<void>>()
    const applyNotification = createNotifySeam(selection, () => services.services)
    // The executors' channel answers each delivery with this settlement,
    // every write settles before the module services that apply it close,
    // and a failed write also fails the durable shutdown result.
    const notify = (episode: NotificationEpisodeInput): Promise<void> => {
      const task = applyNotification(episode)
      const settled: Promise<void> = task.then(() => { writes.delete(settled) }, (error: unknown) => { failures.push(error); writes.delete(settled) })
      writes.add(settled)
      return task
    }
    // The account's own module producers do not act on a failed delivery.
    const accountNotify = scope.own("notification-delivery-failures", containNotifyFailures(notify), (contained) => { contained.end() })
    const onError = (error: unknown): void => {
      log.error("project control operation failed", { error: errorMessage(error) })
    }
    // Closing the project removes its sockets with the directory; a sweep of
    // `fw-ipc-<uid>` removes the directory of an account process that was killed.
    const endpointRoot = process.platform === "win32" ? undefined : await createProcessTemporaryDirectory("fw-ipc")
    scope.own("endpoints", endpointRoot, async (root) => { if (root) await removeProcessTemporaryDirectory(root) })
    if (endpointRoot && Buffer.byteLength(join(endpointRoot, "c.sock")) >= 104) {
      throw new Error("The system temporary directory is too long for private IPC. Set TMPDIR to a shorter owner-only directory.")
    }
    const nonce = randomUUID().slice(0, 8)
    const endpoint = (kind: string) => endpointRoot
      ? join(endpointRoot, `${kind}.sock`)
      : String.raw`\\.\pipe\flywheel-${projectId}-${nonce}-${kind}`
    const projectLabel = project.label
    const projectBlocker = (reason: ReplacementBlockerReason): ReplacementBlocker => ({ projectRoot: directories.projectRoot, projectLabel, reason })
    let chatDefault: RuntimeChatDefault = { kind: "pending" }
    let publicClientAttached = false
    const admission = createReleaseAdmission()
    let stopping = false
    const executionListeners = new Set<(event: FrontendEvent) => void>()
    let repairOutput: (() => Promise<void>) | undefined
    // The statement to the generation that serves now. Each generation hears
    // the union when it starts to serve, before any call reaches it, and
    // again at each change.
    let stateWatchedOutput: ((sessionIds: readonly string[]) => void) | undefined
    const outputWatches = createOutputWatches({ onUnionChange: (sessionIds) => stateWatchedOutput?.(sessionIds) })
    let resetExecution: (() => void) | undefined
    const startChatDefault = (record: ProjectExecutorGeneration): void => {
      if (record.ready) void record.owner.startChatDefault().catch(onError)
    }
    // Admission and a state-only interrupt take turns. A dispatch and the
    // stop also wait for replacement updates, so the executor hears a drain
    // before it takes input or stops.
    const generationControl = createOrderedLane()
    /** Tells the live generation the account's replacement state. A generation that is not ready hears it when it becomes
     *  ready; one that is gone has nothing to hold. */
    const syncReplacement = (record: ProjectExecutorGeneration): void => {
      const replacement = options.replacement
      if (!replacement || !record.ready || record.recovery) return
      const published = replacement.state()
      void generationControl.run(() => record.owner.setReplacement(published)).catch(onError)
    }
    // The executor spawns before the state Worker answers so its module imports
    // overlap the Worker's startup; its admission queues on the Worker, and the
    // executor client wires nothing the executor can act through until the
    // admission result is known. Owned here so a failed Worker handshake rolls the
    // spawned process back with everything acquired after it.
    const generations = scope.own("executor", createProjectExecutorGenerations({
      log,
      ...(options.reportFault === undefined ? {} : { reportFault: options.reportFault }),
      spawn: (next) => {
        const suffix = next === 1 ? "" : String(next)
        return createProjectExecutorClient({
          async admit() {
            startupTrace("executor generation admit start")
            const admitted = await generationControl.run(() => state.execution({ kind: "generation.admit", projectId, generation: next }))
            if (admitted.kind !== "ok") throw new Error("Executor write generation was not admitted")
            startupTrace("executor generation admitted")
          },
          directories, projectId, projectLabel, addressName: project.address.name, generation: next,
          endpoints: { control: endpoint(`c${suffix}`), state: endpoint(`s${suffix}`), output: endpoint(`o${suffix}`), lifecycle: endpoint(`l${suffix}`) },
          launcher: options.launcher, state, persistentProcesses: options.persistentProcesses,
          allowPersistentProcesses: options.allowPersistentProcesses,
          allowPersistentLaunch: async () => (await persistentProcessPolicy({ userDataRoot: directories.userDataRoot, forcedByCli: options.allowPersistentProcesses, owner: config })).effective,
          workerUrl: options.workerUrl, notify, chatDefault: () => chatDefault, loginShellPath: options.loginShellPath, clientsHold: options.clientsHold,
          processorAdmission: options.processorAdmission,
          ...(options.wakes ? { onCapacityWake: options.wakes.report } : {}),
          watchedOutput: outputWatches.union,
          ...(options.listen ? { listen: options.listen } : {}),
          ...(options.executorHeartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: options.executorHeartbeatIntervalMs }),
        })
      },
      serve(record, runtime) {
        const isCurrent = () => generations.current === record && !record.recovery
        const stopBlockerReports = record.owner.onBlockersChanged(() => {
          if (generations.current !== record) return
          options.replacement?.changed()
          checkIdleReclaim()
        })
        const stopRecovery = runtime.onOutputGap?.(async () => { if (isCurrent()) await repairOutput?.() })
        const unsubscribeExecution = runtime.subscribe((event) => {
          if (isCurrent()) for (const listener of executionListeners) listener(event)
        })
        const stateWatches = (sessionIds: readonly string[]): void => runtime.watchOutput?.(sessionIds)
        stateWatches(outputWatches.union())
        stateWatchedOutput = stateWatches
        if (publicClientAttached) startChatDefault(record)
        if (options.replacement && options.replacement.state().kind !== "none") syncReplacement(record)
        options.replacement?.changed()
        // Startup maintenance can settle while the generation opens, when
        // its one check finds the project busy; a ready generation checks.
        checkIdleReclaim()
        options.wakes?.wake()
        return () => {
          if (stateWatchedOutput === stateWatches) stateWatchedOutput = undefined
          unsubscribeExecution()
          stopRecovery?.()
          stopBlockerReports()
          // The waits the ended generation held live are owed again, and only
          // the account's wake asks a paused project for execution.
          if (stopping) return
          options.wakes?.rearm()
          options.wakes?.wake()
        }
      },
      execution: (operation) => state.execution({ ...operation, projectId }),
      onReset: () => resetExecution?.(),
      changed: () => options.replacement?.changed(),
      replacementRequested: () => options.replacement?.state().kind === "requested",
      bus,
      ...(options.buildProof === undefined ? {} : { buildProof: options.buildProof }),
    }), async (owner) => {
      stopping = true
      await generationControl.settled()
      await owner.close()
    })
    const endExecutor = timeline.begin("executor-ready")
    let foregroundReady = false
    let executorOutcome: "ready" | "failed" | undefined
    const completeExecutor = (outcome: "ready" | "failed") => {
      endExecutor(outcome)
      executorOutcome = outcome
      if (foregroundReady) timeline.finish(outcome)
    }
    void generations.current.owner.ready.then(
      () => completeExecutor("ready"),
      () => completeExecutor("failed"),
    )
    endStage = timeline.begin("state-ready")
    try {
      await state.capturePosition()
    } catch (error) {
      // A state Worker that ends before it serves is this build failing to
      // open the project, as an executor that ends before ready is: the
      // fallback counts it, so a source that cannot recover the store
      // returns the lane to its proved build (PI-UPDATES-008, PI-UPDATES-009).
      if (!state.available) options.buildProof?.failedToOpen(error)
      throw error
    }
    endStage()
    startupTrace("project state worker ready")
    endStage = timeline.begin("modules")
    options.onStartupStep?.({ step: "project-modules" })
    const transports = scope.own("transports", createModuleTransports(), (owner) => owner.dispose())
    const runtimeBlockers = async (): Promise<readonly ReplacementBlocker[]> => {
      const hold = generations.replacementHold()
      if (hold === undefined) return []
      if (hold !== "live") return [projectBlocker(hold)]
      // An executor that misses its read before it reports any list has its
      // loop inside a call, so it counts as an admitted call.
      return (await generations.current.owner.blockers()) ?? [projectBlocker("call")]
    }
    const personMessageListeners = new Set<(sessionId: string) => void>()
    // The project's profile when a request names none, as its executor resolves it.
    const authProfiles = new AuthProfileManager({ ...directories, config: () => config.snapshot().config })
    const services = scope.own("modules", composeAccountProjectModuleServices(installedModules(), enabled, {
      storage, config,
      directories, launcher: options.launcher.scope, projectRegistry: options.registry, projectStates: options.projectStates, project,
      readFaultReport: (source) => source === "service" ? options.readServiceFaultReport?.() : generations.failedReport(),
      ...(options.webClient === undefined ? {} : { webClient: options.webClient }),
      ...(options.accountModules === undefined ? {} : { accountModules: options.accountModules }),
      transports, eventStore: state, projectionReader: state, eventWriter: state.writer, onStored: state.onStored,
      profileStore: options.registry.profileStore, authProfileId: () => authProfiles.inspect().id,
      publish: bus.publish, snapshotPosition: bus.snapshotPosition, notify: accountNotify.notify, chatDefault: () => chatDefault,
      onFrontendEvent(listener) { bus.addListener(listener); return () => bus.removeListener(listener) },
      // Module services start with the project's deferred work, after the client exists.
      readUnreadChats: (): Promise<RuntimeUnreadChatsSnapshotResult> => client.query({ type: "unreadChatsSnapshot" }),
      clientPlaces: (): ClientPlaces => client.places,
      runTask: (task, signal) => runTask(task, signal),
      onPersonMessage(listener) {
        personMessageListeners.add(listener)
        return () => { personMessageListeners.delete(listener) }
      },
      reportDeadline: async (source, at) => { await options.wakes?.report(at, source) },
      onSelectionChanged: (listener) => config.subscribe("moduleSelection", listener),
    }), async (owner) => {
      await Promise.all(writes)
      await owner.dispose()
      if (failures.length) throw new AggregateError(failures, "Account notification durability failed")
    })
    services.reconcile()
    const routes = scope.own("routes", composeAccountModuleProtocolRuntimes(installedModules(), {
      modules: services.services, publish: bus.publish, snapshotPosition: bus.snapshotPosition,
    }, enabled), (owner) => owner.dispose())
    scope.own("selection", config.subscribe("moduleSelection", () => {
      services.reconcile()
      routes.selectionChanged()
    }), (stop) => stop())
    startupTrace("project modules composed")
    endStage()
    // A stopping executor runs no call it has not admitted, and it refuses
    // each call it reads rather than leave the call's outcome unknown, however
    // its stop began. A refused call is taken again once that generation has
    // ended, as a call sent after the end is taken: a person's input by the
    // generation that follows, and a read by the history, the generation a
    // restart starts, or for a transcript read, the generation it asks for.
    // Undefined means the call was refused.
    const onGeneration = async <A>(record: ProjectExecutorGeneration, call: (runtime: Awaited<ProjectExecutorGeneration["owner"]["ready"]>) => Promise<A>): Promise<{ readonly answer: A } | undefined> => {
      try {
        return { answer: await call(await record.owner.ready) }
      } catch (error) {
        if (!(error instanceof ProjectExecutionStopping)) throw error
        await record.owner.closed
        return undefined
      }
    }
    /** Runs a task of a module's account service in the project's executor. The channel keeps
     *  its one run through a lost transport. A generation that ends during the task leaves it to the next one, because a
     *  task can be repeated (ARCH-RUNTIME-106). A close of the project rejects it with `ProjectExecutionStopping`. */
    const runTask = async (task: ProjectTaskRequest, signal: AbortSignal): Promise<Schema.Json> => {
      using _work = admission.enter()
      const runOnce = async () => {
        const record = await awaitWithAbortSignal(generations.serving("runtime"), signal)
        signal.throwIfAborted()
        try {
          return await onGeneration(record, (runtime) => {
            if (runtime.runTask === undefined) throw new Error("This project's executor runs no module task")
            return runtime.runTask(task, signal)
          })
        } catch (error) {
          // The end of a generation marks it before it closes the channel, which fails the task.
          if (record.recovery) return undefined
          throw error
        }
      }
      for (;;) {
        signal.throwIfAborted()
        try {
          const taken = await runOnce()
          if (taken) return taken.answer
        } catch (error) {
          if (!stopping) throw error
        }
        if (stopping) throw new ProjectExecutionStopping()
      }
    }
    const dispatch = async <C extends FrontendMutation>(command: C): Promise<MutationResult<C>> => {
      for (;;) {
        const record = stopping ? generations.current : await generations.serving(executionAskerOf(command))
        await generationControl.settled()
        if (stopping) {
          await record.owner.closed
          throw new Error(PROJECT_CLOSING)
        }
        using _attach = command.type === "session.activate" ? admission.enter() : undefined
        const taken = await onGeneration(record, (runtime) => runtime.dispatch(command))
        if (!taken) continue
        const { answer } = taken
        if (command.type === "session.send" && answer && "ok" in answer && answer.ok && !("confirmedSubmissionIds" in answer)) {
          for (const listener of personMessageListeners) listener(command.sessionId)
        }
        return answer
      }
    }
    function query<Q extends RuntimeQuery>(request: Q, queryOptions?: RuntimeQueryOptions): Promise<RuntimeQueryResult<Q>>
    // oxlint-disable-next-line eslint/no-inner-declarations -- overload keeps query/result discrimination at the runtime boundary
    async function query(request: RuntimeQuery, queryOptions?: RuntimeQueryOptions): Promise<RuntimeQueryResult<RuntimeQuery>> {
      // Only the executor serves transcripts and mutation evidence, so these reads ask for a
      // generation as an open tab does, and fails with that ask (ARCH-RUNTIME-016).
      const asker = readAskerOf(request)
      for (;;) {
        const snapshotPosition = bus.snapshotPosition(runtimeReadAnchor(request.type))
        const record = generations.current
        const live = await record.started && !record.recovery
        if (!live && asker === undefined) {
          // A passive read waits for the recovery that is running and never starts another.
          await record.recovery?.attempt
          const historical = await serveRuntimeBackgroundQuery(history, request, snapshotPosition)
          if (historical !== undefined) return historical
        }
        const serving = live ? record : await generations.serving(asker)
        // A read is idempotent, so one its generation's end cut off is taken
        // again like a refused one: a detached call's outcome is unknown, and
        // the next pass finds the history or the generation that follows.
        const taken = await onGeneration(serving, (runtime) => runtime.query(request, queryOptions)).catch((error: unknown) => {
          if (error instanceof ProjectExecutionChannelDetached || serving.recovery) return undefined
          throw error
        })
        if (taken) return taken.answer
      }
    }
    const executionClient: ProjectControlExecutor = {
      onOutputGap(listener) {
        repairOutput = listener
        return () => { if (repairOutput === listener) repairOutput = undefined }
      },
      query,
      dispatch,
      hideSession: (sessionId) => generations.withdraw((runtime) => runtime.hideSession(sessionId)),
      subscribe(listener) {
        executionListeners.add(listener)
        return () => { executionListeners.delete(listener) }
      },
      async close() { executionListeners.clear() },
    }
    endStage = timeline.begin("facade")
    options.onStartupStep?.({ step: "project-runtime" })
    const client = scope.own("client", createProjectControlClient({
      state, executor: executionClient, directories,
      resolveWorkflowInterrupt: (id, targets) => resolveWorkflowInterrupt(state, id, targets),
      history,
      awaitGenerationRecovery: async () => {
        await generations.current.recovery?.attempt
      },
      generationRecovered: () => generations.current.recovered.promise,
      awaitAnswer: () => generations.awaitAnswer("interrupt"),
      executionPaused: () => generations.current.recovery !== undefined,
      restartScheduled: () => generations.restartScheduled,
      executionClosing: () => stopping,
      orderInterrupt: generationControl.run,
      executorState: () => generations.state,
      onExecutionReset(listener) {
        resetExecution = listener
        return () => { if (resetExecution === listener) resetExecution = undefined }
      },
      executionCwd: directories.executionCwd, runtimeVersion: options.version, runtimeBuildId: runningDisplayBuildId(),
      authProfiles,
      chatDefault: () => chatDefault,
      setChatDefault: (value) => { chatDefault = value },
      onPublicSubscriptionChange(active) {
        publicClientAttached = active
        if (active) startChatDefault(generations.current)
      },
      admitMutation: admission.enter,
      onClientAction() { lastClientAction = Date.now() },
      accountModules: routes, bus, onError, updates: options.updates, service: options.service,
      sessionHolds: options.sessionHolds,
    }), (owner) => owner.close())
    endStage()
    const autoDelete = scope.own("session-auto-delete", createSessionAutoDelete({
      config, projectRoot: directories.projectRoot, projectId,
      sessions: state.sessions, notify: accountNotify.notify,
      deleteSession: async (sessionId, inactiveBefore) => {
        const result = await dispatch({ type: "session.delete", sessionId, inactiveBefore })
        if (!result.ok) throw new Error("Automatic session deletion failed")
        return result.sessionRemoved === true
      },
    }), (owner) => owner.dispose())
    scope.sequence("executor", "stop-runners", ["session-auto-delete", "client", "executor"])
    scope.shutdown("maintenance", "stop-runners")
    scope.sequence("idle-reclaim", "stop-runners", ["idle-reclaim-facts", "idle-reclaim"])
    scope.sequence("account-modules", "flush-durable-state", ["selection", "modules", "notification-delivery-failures"])
    scope.sequence("account-views", "close-client-streams", ["history", "routes", "transports", "bus", "config"])
    scope.sequence("state-worker", "release-state", ["state", "endpoints"])
    const shutdown = { owners: scope.complete() }
    timeline.foregroundReady()
    foregroundReady = true
    if (executorOutcome) timeline.finish(executorOutcome)
    return {
      client, bus, transports,
      /** States a condition that the account observed to this project's person. Never rejects. */
      notify: accountNotify.notify,
      /** The sessions each client connection watches, which the protocol
       *  boundary states, drops, and filters `output.delta` by (ARCH-PROTOCOL-057). */
      outputWatches,
      /** Admits the work that waits for this project's foreground readiness:
       *  its module services and its startup maintenance (ARCH-RUNTIME-012). */
      admitDeferredWork: () => {
        services.start()
        maintenance.admit()
        void maintenance.settled.then(() => {
          idleReclaimArmed = true
          checkIdleReclaim()
        })
        autoDelete.start()
      },
      blockers: runtimeBlockers,
      /** Freeze admission only after the current generation proves idle. */
      reserveIdle: () => admission.reserve(async () => {
        const record = generations.current
        const hold = generations.replacementHold()
        if (hold !== "live") return hold === undefined
        const report = await record.owner.blockers("fresh")
        return report?.length === 0 && generations.current === record && generations.replacementHold() === "live"
      }),
      syncReplacement: () => syncReplacement(generations.current),
      /** The account's wake repairs an ended executor and leaves it paused
       *  when nothing is due. When work is due, the runtime asks for a restart
       *  and its serving executor continues the saved work (ARCH-SESSIONS-039).
       *  The wake waits on each generation that serves, so one proven wedged
       *  is ended. During a replacement, the successor continues the work. */
      async continueSavedWork(capacityAt: number | null = null, moduleDue = false): Promise<ProjectWakeResult> {
        using _work = admission.enter()
        const release = generations.awaitAnswer("continuation")
        try {
          if (await generations.repairPaused() && !moduleDue && (capacityAt === null || capacityAt > Date.now())) {
            const { cut, commands } = await readSavedWork()
            if (!cut && !commands) return { owed: false, at: capacityAt, next: capacityAt }
          }
          const { pending, at, next } = await (await generations.serving("runtime")).owner.continueSavedWork()
          return { owed: pending > 0, at, next }
        } finally { release() }
      },
      runTask,
      dispose: () => {
        timeline.finish("incomplete")
        return runRuntimeShutdownBarrier(shutdown)
      },
    }
  } catch (error) {
    endStage?.("failed")
    timeline.finish("failed", error)
    await scope.releaseAcquired()
    throw error
  }
}

export type ProjectControlRuntime = Awaited<ReturnType<typeof createProjectControlRuntime>>
