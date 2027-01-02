import { installedModules, repositoryObservers, workflowRunOwner, reconcileModuleDefinitions, shippedDefinitionBundles, type FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js";
import { composeRoleProtocolProjection } from "../../auth/models/role-protocol-projection.js"
import { createModuleTransports, type ModuleTransports } from "./module-transports.js"
import { resolve } from "node:path"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createKeyResolver, createOwnedCredentialCommandRunner } from "../../../../infra/providers/auth/resolve-key.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import { runDaemonizingCommand } from "../../../../infra/supervision/persistent/daemonizing-command.js"
import { commandUsageFile } from "../../../../infra/platform/files/paths.js"
import type { ProjectDirectories, StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { ensureEventLoopLagSampler } from "../../../../infra/diagnostics/event-loop-lag.js"
import { startupTrace } from "../../../../infra/diagnostics/startup-trace.js"
import { createStartupTimeline } from "../../../../infra/diagnostics/startup-timeline.js"
import { backgroundLauncher, type LauncherScope } from "../../../../infra/process-supervisor.js"
import type { PersistentProcessClient } from "../../../../infra/supervision/persistent/persistent-process-manager.js"
import type { BridgedPersistentProcessClient } from "../../../../infra/supervision/persistent/persistent-process-bridge.js"
import type { RuntimeChatDefault } from "../../../../protocol/runtime/app-service-types.js"
import { createReplacementReport, type ReplacementBlocker, type ReplacementState } from "../replacement-blockers.js"
import { continueOwedWork } from "./owed-work-continuation.js"
import { continueCapacityWaits } from "./capacity-wait-continuation.js"
import { createSavedWorkContinuation, type SavedWorkContinuation } from "./saved-work-continuation.js"
import { createProjectTasks, type ProjectTasks } from "../project-tasks.js"
import { createModelPayerNotices } from "../../../session/control/messaging/model-payer-notices.js"
import { registerCapacityWaits } from "../../../session/control/capacity-wait.js"
import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import type { ProjectStateSessionManager } from "../../project-state/project-state-sessions.js"
import { composeExecutorCommandHandover, endSavedScriptsOf, savedCommandSteps } from "./executor-command-handover.js"
import { queueStartupRecovery } from "../../../session/history/startup-recovery.js"
import { reconcileChildSessionCompletions } from "../../../session/control/children/child-session-reconciliation.js"
import { routeChildResultNotices } from "../../../session/control/children/child-reconciliation-fault.js"
import { liveChildRuns, runningChildSessionIds, onLiveSessionRemoved, liveSessionControl } from "../../../session/control/live-session-control.js"
import { bindSessionStops } from "../../../session/control/module-session-operations.js"
import { attachedRunnerDelivery } from "../../supervisor/session-background-notifications.js"
import { createChildSessionControl } from "../../../session/control/messaging/child-session-control.js"
import { childSessionProjectionAttachment } from "../../../session-store/child-session-projection.js"
import { bindModuleHost, composeModuleHosts } from "../../../../infra/definitions/modules/retained-operation-hosts.js"
import { workflowLaunchHost } from "../../../workflow-host/lifecycle/launch-operation-contract.js"
import { createRuntimeConfigOwner, type RuntimeConfigSnapshot } from "../../../config/runtime-config-owner.js"
import { publishCustomProvidersFromConfig } from "../../../config/custom-providers.js"
import { startModulePolicy } from "../../../config/policy/module-policy.js"
import { createRuntimeModuleComposer, serveExecutionEnvironments } from "./runtime-module-composition.js"
import { installedAccessProviderIds } from "../../../module-contract/module-composition.js";
import type { WorkflowsMode } from "../../../../protocol/runtime/module-protocol-types.js"
import { definitionRoots, type ProjectDefinitionRegistry } from "../../../../workflows/definitions/definition-registry.js";
import { watchDefinitionRoots } from "../../definitions/definition-root-watcher.js"
import { skillStoreRoots } from "../../../../workflows/skills/skills.js"
import { createInstalledDefinitionRegistry } from "../../definitions/definition-catalog.js"

import { createModuleProjection } from "../../projections/module-projection.js"
import { createRuntimeConfigProjection } from "../../projections/runtime-config-projection.js"
import { persistentProcessPolicy } from "../../../config/policy/persistent-process-policy.js"
import { shellWriteGuardObserver } from "../../../config/policy/shell-write-guard-policy.js"
import { createSessionViewLoader } from "../../projections/session-view.js"
import { createFlywheelAppService, type FlywheelAppServiceDeps } from "../../app-service.js"
import { composeAuthLogin, composeServerSetup } from "../../auth/login/auth-login-composition.js"
import { createAuthRuntime, type AuthRuntime } from "../../auth/auth-runtime.js"
import type { HeadlessAuthSelection } from "../../auth/headless/headless-profile-runtime.js"
import { createLazyWorkflowController } from "./lazy-workflow-controller.js"
import { composeModuleProtocolRuntimes } from "../../module-protocol-host.js"
import { createStartedAgentStates } from "../../../workflow-host/started-agent-states.js"
import { composeBackgroundIndex } from "../../background/background-index-publisher.js"
import { createRuntimeSupervisor } from "../../supervisor/runtime-supervisor.js"
import { createChatRunnerLoader } from "../../supervisor/chat-runner-loader.js"
import type { ChatRunner } from "../../../chat/runner-types.js"
import { createIdleCompactionPolicy } from "../../../chat/idle-compaction.js"
import type { RuntimeRunnerCapabilities, RuntimeSupervisor } from "../../supervisor/runtime-supervisor-types.js"
import { createFastSwitch } from "../../definitions/commands/fast-command.js"
import { createCommandInvokeService } from "../../definitions/commands/command-invoke-service.js"
import { doctorReport } from "../../definitions/commands/module-health.js"
import { createRuntimeBackgroundLane } from "../../background/runtime-background-lane.js"
import { runRuntimeShutdownBarrier, shutdownOwner, type RuntimeShutdownRequest, type RuntimeShutdownResult } from "../../runtime/runtime-shutdown.js"
import { createRuntimeOwnership, type RuntimeOwnership } from "../../runtime/runtime-ownership.js"
import { completeProjectExecutionOwnership, requireShutdownOwner } from "./project-execution-ownership.js"
import { createProcessBackgroundClient } from "../../background/worker-background-client.js"
import { createBreadcrumbMaintenance } from "../../../session/persistence/storage/session-artifacts.js"
import { createCommandCatalogProjection } from "../../definitions/commands/command-catalog-projection.js"
import { configuredAgentTypes, createDefinitionAvailability } from "../../../config/policy/definition-availability.js"
import { loadBundledDefaultCatalog } from "../../../../workflows/definitions/bundled-defaults.js"
import { readDefinitionStalenessReport } from "../../../../workflows/definitions/override-staleness.js"
import { createDefinitionOverrideService } from "../../definitions/definition-overrides/override-service.js"
import { systemPromptFileNotice } from "../../definitions/definition-overrides/system-prompt-notice.js"
import { createDefinitionOverrideBaselineOwner } from "../../../../workflows/definitions/override-baselines.js"
import { acquireSharedProviderAvailability, disposeSharedProviderAvailability, getSharedProviderAvailability } from "../../../agent-runtime/llm/routing/shared-provider-availability.js"
import { composeSubscriptionNotifications } from "./subscription-notification-composition.js"
import { composeModuleProcessServices, createNotifySeam } from "./module-service-host.js"
import { containNotifyFailures } from "./contained-notify.js"
import { createGitAiAttributionService } from "../../../agent-runtime/git-ai-attribution-service.js"
import { createGitAiAttributionProjection } from "../../projections/changes/git-ai-attribution-projection.js"
import { createCommandUsageProjection } from "../../definitions/commands/command-usage-projection.js"
import { createStreamingEditValidationService } from "../../../agent-runtime/tools/edit/streaming-edit-validation.js"

import { accessProviderRegistry } from "../../../config/models/access-provider-registry.js"
import type { RuntimeChatKernel } from "../../supervisor/runtime-chat-kernel.js"
import type { NotificationEpisodeInput } from "../../../../infra/substrate/events/notification-episode.js"
import { createRuntimeWorkSettlement, serveChatSettlement, createSettledRuntimeDispatch, liveWorkSettlementOwners } from "../../supervisor/runtime-work-settlement.js"
import { heldSessionLineage, sessionSubtree } from "../../../session/metadata/catalog/session-subtree.js"
import { readChatTurnEnd } from "../../../session/control/chat-session-run-evidence.js"
import { isResumableTurnEnd } from "../../../session/conversation/turn-end-record.js"
import { stateFirstRoot } from "../../../workspace-state/former-data-folder.js"
import type { MutationEvidenceService } from "../../projections/changes/mutation-evidence-service.js"
import type { UsageAuthorityHost } from "../../../../infra/providers/llm/usage/usage-authority-host.js"
const log = Log.create({ service: "runtime-composition" })

export interface RuntimeCompositionOptions extends StartupDirectories {
  /** The state Worker of the account service that serves this runtime. Its
   *  repairs record what an exit cut, and the next start continues it.
   *  Absent for a one-shot runtime, which continues nothing. */
  readonly served?: Pick<ProjectStateSessionManager, "settleRecovery" | "recoverOrphanedRuns"> & { readonly addressName: string }
  /** Resolves an invocation completion port for its bound root only. */
  readonly rootChatCompletion?: RuntimeRunnerCapabilities["rootChatCompletion"]
  /** The project's id, which the record of a person's choice names. Absent for a one-shot runtime. */
  readonly projectId?: string
  /** The account registry's label for this project, carried by every
   *  replacement blocker this composition reports. Defaults to the directory name. */
  readonly projectLabel?: string
  readonly chatDefault?: RuntimeChatDefault
  readonly notify?: (episode: NotificationEpisodeInput) => Promise<void>
  readonly workerUrl: string
  /** Launch authority of the generation this composition belongs to. Every
   *  process a tool starts is launched through it, so ending the generation
   *  ends what it launched. */
  readonly launcher: LauncherScope
  readonly persistentProcesses: PersistentProcessClient | BridgedPersistentProcessClient
  readonly allowPersistentProcesses: boolean
  /** The composition serves attached clients: the account service's project
   *  executor. Usage polling runs only there, and every other composition,
   *  such as headless chat, is headless: its shell offers no mutating
   *  declaration (PI-AGENT-119). */
  readonly interactive?: boolean
  /** The thread that each profile's usage authority runs on: the thread of the composition by default. */
  readonly usageAuthorityHost?: UsageAuthorityHost
  /** Canonical active tools omitted from every runner and workflow admission in this run. */
  readonly disabledTools?: readonly string[]
  /** A headless run's own profile selector and auth snapshot. */
  readonly headlessAuth?: HeadlessAuthSelection
  /** Tells the account the project's earliest owed capacity time and
   *  resolves once it holds it. Absent where no account serves the project. */
  readonly recordCapacityWake?: (at: number | null, source?: string) => Promise<void>
}

export interface RuntimeComposition {
  readonly bus: RuntimeChatKernel["bus"]
  readonly client: ReturnType<typeof createFlywheelAppService> & { readonly runTask: ProjectTasks["run"] }
  /** Starts canonical default resolution after the output subscriber exists. */
  readonly startChatDefault: () => void
  readonly adoptBlankChat: RuntimeSupervisor["adoptBlankChat"]
  /** The relay reverse transport registers its accept handler here, so a
   *  paired phone attaches to this composition through the same RPC server
   *  the local transport serves. */
  readonly transports: ModuleTransports
  /** This composition's contribution to the shutdown barrier its host runs: the
   *  admission it closes and, per phase, the owners it is the sole owner of. A
   *  host that owns more of a phase extends the owner array; it never runs a
   *  second barrier, because a nested barrier keeps running over the same
   *  resources after the outer one moved on. */
  readonly shutdown: RuntimeShutdownRequest
  /** What this project owns that is live, each with the reason that says
   *  whether it delays a replacement; empty means idle (PI-REMOTE-020). */
  blockers(): Promise<ReplacementBlocker[]>
  /** The account's replacement state, as its owner last published it. It
   *  only decides whether this project watches its own blocker changes: no
   *  client sees it, and no mutation is refused either way. */
  setReplacement(state: ReplacementState): void
  /** Told, coalesced, when this project's blockers may have changed while a
   *  replacement is held. */
  onBlockersChanged(listener: () => void): () => void
  /** Continues everything that the project saved. */
  readonly continueSavedWork: SavedWorkContinuation["run"]
  /** Drains the durable writers and stops no runner, for the executor's fatal
   *  path: the facts written before a fatal failure reach the store before
   *  the process exits. It is the same single settlement that the barrier's
   *  flush-durable-state phase joins, so a fatal failure during a stop drains
   *  the writers once. */
  flushDurableState(): Promise<void>
  /** Loads the native libraries of the search and image tools on the background
   *  Worker, so that the first tool call that needs one does not hold this loop
   *  while the operating system validates the file (ARCH-RUNTIME-087). A host asks
   *  once, after it reported the runtime ready. Rejects when the Worker did
   *  not run it, and as an abort when the runtime's disposal withdrew it. A
   *  failure changes nothing: each tool loads its library at its first use. */
  prepareToolLibraries(): Promise<void>
  /** The barrier's last phase for either host: close the event store, then hand
   *  back this project's state generation. The lease and the event-store runtime
   *  are each single-release, so the descriptor closes exactly once however many
   *  hosts hold this contribution. */
  releaseState(): Promise<void>
  /** Ordered graceful teardown. `clientsHold` is the stop's word on whether a
   *  client holds the project: each tab such a client shows attaches its
   *  session again, so the stop keeps every empty chat for it, and a stop
   *  that no client holds the project through removes them (ARCH-RUNTIME-024, PI-INTERACTION-075). */
  dispose(stop: { readonly clientsHold: boolean }): Promise<RuntimeShutdownResult>
}

/** Stall gates for the runtime thread: control-plane RPCs live on this loop,
 *  so every stall past the first bound is latency, observed at DEBUG with its
 *  attribution for measuring fairness between sessions on that thread. A
 *  stall past the second is a pause a person sees in typing or scrolling, and
 *  reaches the default level. The request timing facts attribute lag to each
 *  request. */
const RUNTIME_LOOP_STALL_OBSERVE_MS = 50
const RUNTIME_LOOP_STALL_WARN_MS = 250

/** Compose one project's runtime, owning everything it acquires until it can
 *  hand ownership to the caller. Construction after workspace preparation opens
 *  the event store, the module services, the background Worker lane, the runner
 *  pool, and the account-global availability authority, and none of them has a
 *  disposal closure yet: a throw from any await or constructor below hands back
 *  what is already open, newest first, and the state generation last. */
export async function assembleProjectRuntime(
  options: RuntimeCompositionOptions,
  createKernel: (scope: RuntimeOwnership, backgroundLane: ReturnType<typeof createRuntimeBackgroundLane>) => Promise<RuntimeChatKernel>,
): Promise<RuntimeComposition> {
  const timeline = createStartupTimeline({
    owner: "project-execution",
    context: { projectRoot: options.projectRoot, pid: String(process.pid) },
    stages: ["prepare", "kernel", "modules", "services"],
  })
  const scope = createRuntimeOwnership((err) => {
    log.warn("runtime composition cleanup failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
  })
  let endStage: ReturnType<typeof timeline.begin> | undefined
  try {
    const result = await composeRuntime(options, scope, createKernel, (name) => {
      endStage = timeline.begin(name)
      return endStage
    })
    timeline.foregroundReady()
    timeline.finish()
    return result
  } catch (err) {
    endStage?.("failed")
    timeline.finish("failed", err)
    await scope.releaseAcquired()
    throw err
  }
}

async function composeRuntime(options: RuntimeCompositionOptions, scope: RuntimeOwnership, createKernel: (scope: RuntimeOwnership, backgroundLane: ReturnType<typeof createRuntimeBackgroundLane>) => Promise<RuntimeChatKernel>, beginStage: ReturnType<typeof createStartupTimeline>["begin"]): Promise<RuntimeComposition> {
  const endPrepare = beginStage("prepare")
  startupTrace("runtime composition start")
  const executionCwd = resolve(options.executionCwd)
  const projectRoot = resolve(options.projectRoot)
  const { userDataRoot, accountHome, stateDir, settingsDir, served, recordCapacityWake } = options
  const directories = { projectRoot, stateDir, ...(settingsDir === undefined ? {} : { settingsDir }), userDataRoot, accountHome } satisfies ProjectDirectories
  log.debug("runtime composition start", { projectRoot, executionCwd })
  stateFirstRoot(directories, served?.addressName)
  scope.own("event-loop-lag-sampler", ensureEventLoopLagSampler({ observeStallsFromMs: RUNTIME_LOOP_STALL_OBSERVE_MS, warnOnStallMs: RUNTIME_LOOP_STALL_WARN_MS }), (sampler) => { sampler[Symbol.dispose]() })
  scope.own("persistent-process-client", options.persistentProcesses, (client) => { client.close() })
  const runtimeConfig = scope.own("runtime-config", await createRuntimeConfigOwner({ userDataRoot, project: directories }), (owner) => owner.dispose())
  const { config: initialConfig, warnings: initialConfigWarnings } = runtimeConfig.snapshot()
  publishCustomProvidersFromConfig(initialConfig)
  if (initialConfigWarnings.length > 0) log.warn("runtime-config-normalized", { code: "runtime-config-normalized", count: initialConfigWarnings.length })
  // Every mutating and work-admitting root builds its own capability
  // projection before it can admit optional work, so a direct or test
  // construction never depends on the CLI.
  const { policy: capabilities } = await startModulePolicy({ userDataRoot }, runtimeConfig)
  const composeModules = createRuntimeModuleComposer(options.disabledTools)
  const moduleSelection = (): FirstPartyModuleComposition => composeModules(capabilities.state())
  if (moduleSelection().warnings.length > 0) log.warn("runtime-capability-module-warning", { code: "runtime-capability-module-warning", count: moduleSelection().warnings.length })
  log.debug("runtime capability modules composed", { moduleCount: moduleSelection().enabledModuleIds.length })
  // Installed owners admit and run their optional store recovery before
  // definitions open.
  await reconcileModuleDefinitions({ directories, capabilities })
  // Construct the lazy lane before the executor kernel so every foreground
  // summary view shares it. Construction does not start its Worker.
  const backgroundClient = scope.own(
    "background-process-client", createProcessBackgroundClient({ workerUrl: options.workerUrl, logHome: { stateDir }, rebuildsSummaries: false }), (owned) => owned.dispose(),
  )
  const backgroundLane = scope.own("background-lane", createRuntimeBackgroundLane(projectRoot, {
    createClient: () => backgroundClient.acquire(directories),
  }), (lane) => lane.dispose())
  // One owner of the breadcrumb sweep for this runtime, which the runners of
  // every prepared profile ask. A pass reads every breadcrumb file of the
  // project, so it runs on the background Worker, never on this loop (ARCH-RUNTIME-011).
  const breadcrumbMaintenance = createBreadcrumbMaintenance(stateDir, () => backgroundClient.sweepBreadcrumbs(stateDir))
  startupTrace("runtime background lane prepared")
  endPrepare()
  const endKernel = beginStage("kernel")
  const kernel = await createKernel(scope, backgroundLane)
  endKernel()
  const endModules = beginStage("modules")
  // Every definition root is observed before the registry reads it, so the
  // first load and the events after it cover every change without a
  // reconciliation pass. The command catalog names what a change runs.
  const skillRoots = skillStoreRoots(directories)
  const definitionWatch = scope.own("definition-root-watch", watchDefinitionRoots({ roots: definitionRoots(directories, skillRoots) }), (watch) => watch.dispose())
  // One owner per project: every definition read in this realm resolves through
  // it, so discovery, dispatch, and writes cannot disagree about the project.
  const definitions = createInstalledDefinitionRegistry({ ...directories, skillRoots })
  // Availability is derived from the complete registry and the live capability
  // projection, before any consumer of it exists. A settings change republishes
  // it, so the command roster and every new admission read one projection.
  // The agent types turned off are its second input, and a configuration publication republishes them.
  const agentTypes = configuredAgentTypes(runtimeConfig)
  const availability = await createDefinitionAvailability({ definitions, capabilities, agentTypes })
  scope.own("definition-availability-subscription", capabilities.onChange(() => { void availability.refresh() }), (unsubscribe) => { unsubscribe() })
  scope.own("definition-availability-agent-types", agentTypes.follow(availability), (unsubscribe) => unsubscribe())

  // One credential resolver per generation: a `!command` key runs its helper at
  // most once for everything composed below.
  const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(options.launcher))
  startupTrace("runtime definition registry created")
  const { runtime, eventReader, projectionReader, eventStore, eventWriter, manager, sessionOwnerPid, sessionStore, workflowHosts, keeper, bus, transcriptCache, projections } = kernel
  // A person's message to an agent of a workflow that they interrupted waits
  // while a module the run requires is off. Each selection change offers it to
  // the agent again, and the agent continues once its run is admitted (ARCH-RUNTIME-068, ARCH-WORKFLOWS-031).
  scope.own("workflow-held-messages", capabilities.onChange(() => { for (const id of workflowHosts.allIds()) void workflowHosts.get(id)?.continueHeldMessages() }), (unsubscribe) => { unsubscribe() })
  // Every completion sweep of this store, whoever starts it, states on the
  // parent whether its finished children can report back.
  scope.own("child-result-notices", routeChildResultNotices(eventReader, (sessionId, operation) => {
    sessionStore.updateEntry(sessionId, { noticeOperation: { operation, timestamp: Date.now() } })
  }), (unroute) => { unroute() })
  // The durable rows of this executor's capacity waits (ARCH-SESSIONS-039).
  // The ledger closes as the stop begins, so every wait the stop ends
  // continues in the next executor.
  const capacityWaits = scope.own("capacity-waits", registerCapacityWaits(eventReader, { reader: projectionReader, writer: eventWriter, ...(recordCapacityWake ? { recordWake: recordCapacityWake } : {}) }), (ledger) => { ledger.dispose() })
  const commandHandover = composeExecutorCommandHandover({ reader: eventReader, projectionReader, writer: eventWriter, launcher: options.launcher, userDataRoot, stateDir, keeper })
  const streamingEditValidation = scope.own("streaming-edit-validation", createStreamingEditValidationService(), (service) => service.dispose())
  // It subscribes before each of its readers, so a commit marks its started
  // set before any of them reads it again.
  const startedAgents = scope.own("started-agent-states", createStartedAgentStates({ reader: projectionReader, onStored: eventStore.onStored }), (states) => { states.dispose() })
  const backgroundIndex = scope.own("background-index", composeBackgroundIndex({ reader: projectionReader, startedAgents, readSession: manager.read, onStored: eventStore.onStored, publish: bus.publish, snapshotPosition: bus.snapshotPosition, sessionStore, onKeptChange: keeper.onChange }), (index) => { index.dispose() })
  // One service per enabled module, once per process, before any producer
  // can raise: the notify seam reads the live selection, so a module turned
  // off hears nothing and no kernel producer names one (ARCH-RUNTIME-048, ARCH-STRUCTURE-034).
  const transports = scope.own("module-transports", createModuleTransports(), (owner) => owner.dispose())
  const deliverNotification = attachedRunnerDelivery(sessionStore)
  // The supervisor is composed after the services that hold this opener, so it reads the supervisor when it runs.
  const openChatRunner = async (sessionId: string): Promise<ChatRunner | undefined> =>
    await runtimeSupervisor.activateSession(sessionId) ? runtimeSupervisor.ensureChatRunner(sessionId) : undefined
  const moduleServices = scope.own("module-services", composeModuleProcessServices(installedModules(), () => moduleSelection().enabledModuleIds, {
    admitModule: async (id, operation) => (await capabilities.admit({ operation, required: [id] })).ok,
    ...(recordCapacityWake ? { reportDeadline: (source: string, at: number | null) => recordCapacityWake(at, source) } : {}),
    transports, onFrontendEvent: (listener) => { bus.addListener(listener); return () => bus.removeListener(listener) },
    directories: { ...directories, executionCwd }, eventStore: eventReader, projectionReader, eventWriter, onStored: eventStore.onStored, publish: bus.publish, snapshotPosition: bus.snapshotPosition,
    // A standalone host keeps profile state in its own store (ARCH-RUNTIME-052).
    profileStore: { reader: projectionReader, writer: eventWriter, onStored: eventStore.onStored },
    authProfileId: () => authRuntime.activeProfile().id,
    sessionManager: manager, sessionStore, config: runtimeConfig, launcher: options.launcher,
    onSelectionChanged: (listener) => capabilities.onChange(() => {
      void (async () => { await listener() })().catch((error: unknown) => log.warn("module selection application failed", { error: errorMessage(error) }))
    }),
    profileAccounting: () => authRuntime, configView: () => configProjection.view(), moduleSelection, notify: (episode) => notify(episode), interactive: options.interactive === true,
    executionEnvironment: () => ({
      authAdmission: authRuntime.sessionAuthAdmission,
      attachProjection: childSessionProjectionAttachment(sessionStore),
      deliverNotification,
      openChatRunner,
    }),
  }, options.notify !== undefined), (services) => services.dispose())
  moduleServices.reconcile()
  // The parent agent's controls of its own children (`process`). The
  // workflow host and the supervisor whose Interrupt they use are composed
  // after the runners that hold these controls, so each control reads them
  // when it runs.
  const childSessions = createChildSessionControl({
    manager, reader: eventReader, projectionReader, writer: eventWriter, projectRoot, stateDir,
    modules: moduleServices.services, deliverNotification,
    hosts: () => moduleHosts,
    interrupt: (sessionId, address) => runtimeSupervisor.interruptSession(sessionId, "agent", address),
  })
  // The seam with its settlement: a forwarded delivery rejects when the
  // account service refuses it, the send fails, or no answer arrives.
  const settledNotify: (episode: NotificationEpisodeInput) => Promise<void> = options.notify ?? createNotifySeam(moduleSelection, () => moduleServices.services)
  const { notify } = scope.own("notification-delivery-failures", containNotifyFailures(settledNotify), (contained) => { contained.end() })
  const configProjection = scope.own("runtime-config-projection", createRuntimeConfigProjection({ owner: runtimeConfig, userDataRoot, projectRoot, projectId: options.projectId, publish: bus.publish, notify }), (projection) => projection.dispose())
  const gitAiAttributionService = scope.own("git-ai-attribution-service", createGitAiAttributionService({ runOwnedCommand: ownedCommandRunner(backgroundLauncher(options.launcher)), runDaemonizingCommand }), (service) => service.dispose())
  const gitAiAttribution = scope.own("git-ai-attribution-projection", createGitAiAttributionProjection({ service: gitAiAttributionService, publish: bus.publish }), (projection) => { projection.dispose() })

  const modelPayerNotices = scope.own("model-payer-notices", createModelPayerNotices({ reader: eventReader, writer: eventWriter, providers: () => accessProviderRegistry(moduleSelection()).selection }), (notices) => notices.settled())

  const persistentPolicy = await persistentProcessPolicy({ userDataRoot, forcedByCli: options.allowPersistentProcesses, owner: runtimeConfig })
  // The permission in force at use time: the config file is re-read, so a
  // setting saved mid-session applies to the next launch.
  const effectivePersistent = async (): Promise<boolean> => (await persistentProcessPolicy({ userDataRoot, forcedByCli: persistentPolicy.forcedByCli, owner: runtimeConfig })).effective
  // The runtime's one capability publication and mutation owner: the config file
  // is the authority, the policy is its live projection, and this is the protocol
  // face of both. Nothing copies a selection out of it.
  const moduleProjection = scope.own("module-projection", createModuleProjection({
    preparePublication: moduleServices.reconcile,
    location: { userDataRoot },
    capabilities,
    persistentProcesses: persistentPolicy,
    runtimeConfig,
    publish: bus.publish,
    notify,
    settlePublication: async () => { await availability.settled() },
  }), async (projection) => { await projection.dispose() })
  const definitionCatalog = loadBundledDefaultCatalog(shippedDefinitionBundles())
  const definitionBaselines = await createDefinitionOverrideBaselineOwner({ userDataRoot, resolutions: definitions.resolutions(), catalog: definitionCatalog, onFirstSeen: systemPromptFileNotice(notify) })
  const definitionOverrides = createDefinitionOverrideService({
    catalog: definitionCatalog,
    baselines: definitionBaselines,
    load: () => readDefinitionStalenessReport(definitions.resolutions(), definitionCatalog, definitionBaselines),
  })
  await definitionOverrides.list()
  // A write in this realm publishes through the watch's ordered reload, so it
  // never waits for the file system to report it.
  const runtimeDefinitions = { ...definitions, definitionOverrides, publishNow: definitionWatch.reloadNow } satisfies ProjectDefinitionRegistry
  // One derivation of the Workflows mode for every reader: the model tool
  // surface, the launch boundary, and the Settings row cannot disagree.
  const workflowMode = (): WorkflowsMode => moduleProjection.workflowsMode()
  // The runtime owns the definition registries, so it owns the one definition
  // watcher: a reload republishes the roster clients render, and resolution of
  // any invocation stays in this realm.
  const commandCatalog = scope.own("command-catalog", createCommandCatalogProjection({
    definitions: runtimeDefinitions,
    availability,
    moduleSelection,
    publish: bus.publish,
    watch: definitionWatch,
    beforeDefinitionsReload: () => reconcileModuleDefinitions({ directories, capabilities }),
    onDefinitionsReloaded: definitionOverrides.refresh,
  }), (catalog) => catalog.dispose())
  const commandUsage = scope.own("command-usage-projection", createCommandUsageProjection({ filePath: commandUsageFile(userDataRoot), publish: bus.publish }), (projection) => { projection.dispose() })
  startupTrace("runtime command catalog created")
  const authRuntime: AuthRuntime = scope.own("auth-runtime-core", await createAuthRuntime({
    ...directories,
    manager,
    capabilities,
    moduleSelection,
    bus,
    settledNotify,
    resolveKey,
    own: (name, resource, dispose) => scope.own(name, resource, dispose),
    subscriptionUsageThresholds: () => [],
    usageAuthorityHost: options.usageAuthorityHost,
    interactive: options.interactive === true,
    sessionStore, workflowHosts, capacityWaits, eventReader, eventWriter, onStored: eventStore.onStored, availability, runtimeConfig,
    chatDefault: options.chatDefault ?? { kind: "pending" },
    persistentProcessesForcedByCli: options.allowPersistentProcesses,
    ...(options.headlessAuth === undefined ? {} : { headlessAuth: options.headlessAuth }),
    workflowPreparation: {
      userDataRoot,
      accountHome,
      definitions: runtimeDefinitions,
      moduleSelection,
      moduleServices: moduleServices.services,
      launcher: options.launcher,
      commandHandover: commandHandover.authority,
      childSessions,
      resolveKey,
      capabilities,
      persistentProcesses: options.persistentProcesses,
      allowPersistentProcesses: effectivePersistent,
      enforcedShellWriteGuard: shellWriteGuardObserver(runtimeConfig),
      gitAiAttribution: gitAiAttributionService,
      streamingEditValidation,
      breadcrumbMaintenance,
      onNotification: notify,
      observeServed: modelPayerNotices.observe,
      ...(options.interactive === true ? {} : { headless: true }),
    },
  }), (owner) => owner.disposeCore())
  const subscriptionUsage = authRuntime.subscriptionUsage
  const { subscriptionSpendConsentMaterializer } = composeSubscriptionNotifications(scope, {
    authRuntime,
    notify,
    projectRoot,
    bus,
    log,
    providerName: (providerId) => accessProviderRegistry(moduleSelection()).selection.shortName(providerId),
  })
  const authLogin = scope.own("auth-login", composeAuthLogin({
    auth: authRuntime,
    resolveKey,
    launcher: options.launcher,
    admit: capabilities.admit,
    log,
  }), (service) => service.dispose())
  startupTrace("runtime auth runtime created")
  scope.own("module-selection-subscription", runtimeConfig.subscribe("moduleSelection", () => subscriptionUsage.refresh()), (unsubscribe) => unsubscribe())
  // One subscriber for both tables: an edit that changes both runs it once.
  const applyConfigProviders = async (snapshot: RuntimeConfigSnapshot): Promise<void> => {
    publishCustomProvidersFromConfig(snapshot.config)
    await moduleProjection.refresh()
    await authRuntime.publishStatus()
    await subscriptionUsage.refresh()
  }
  for (const section of ["custom_providers", "local_providers"] as const) scope.own(`${section.replace("_", "-")}-subscription`, runtimeConfig.subscribe(section, applyConfigProviders), (unsubscribe) => unsubscribe())
  const sessionViewLoader = createSessionViewLoader({ reader: eventReader, projectionReader, writer: eventWriter })

  startupTrace("runtime session view loader created")
  const onRunnerError = (_id: string, message: string): void => {
    Log.Default.warn("runner error", { error: message })
  }
  const workflows = createLazyWorkflowController({
    create: async () => {
      const { createWorkflowController } = await import("../../../workflow-host/lifecycle/controller.js")
      return createWorkflowController({
        sessionStore,
        workflowHosts,
        openChatRunner,
        manager,
        ...directories,
        definitions: runtimeDefinitions,
        capabilities,
        composeModules,
        availability,
        workflowMode,
        onRunnerError,
        eventReader,
        projectionReader,
        eventWriter,
        authAdmission: authRuntime.sessionAuthAdmission,
        reconcileChildSessionCompletions: (parentSessionId) => runtimeSupervisor.reconcileChildSessionCompletions(parentSessionId),
      })
    },
  })
  startupTrace("runtime workflow proxy created")
  if (served) {
    scope.own("startup-recovery", queueStartupRecovery(served.recoverOrphanedRuns, log), (cancel) => { cancel() })
    scope.own("execution-environments", serveExecutionEnvironments({
      repositoryObservers: () => repositoryObservers(moduleSelection(), moduleServices.services),
      addressName: served.addressName, directories, projectionReader, eventWriter, launcher: options.launcher, config: runtimeConfig, deliverNotification,
      adoptWorkspace: async sessionId => { await (await openChatRunner(sessionId))?.adoptHandedOver() },
    }, runtimeDefinitions), (environments) => environments?.dispose())
  }
  let evidenceService: Promise<MutationEvidenceService> | undefined
  const mutationEvidence = () => {
    evidenceService ??= import("../../projections/changes/mutation-evidence-service.js").then(({ createMutationEvidenceService }) => createMutationEvidenceService({ reader: eventReader, manager, projectRoot }))
    return evidenceService
  }
  const runnerCapabilities = Promise.resolve<RuntimeRunnerCapabilities>({
    rootChatCompletion: options.rootChatCompletion,
    runnerLoader: createChatRunnerLoader({ authAdmission: authRuntime.sessionAuthAdmission }),
    definitions: runtimeDefinitions,
    moduleSelection,
    proactiveCompactionThreshold: () => runtimeConfig.snapshot().config.proactive_compaction_threshold,
    idleCompaction: createIdleCompactionPolicy(runtimeConfig),
    moduleServices: moduleServices.services,
    workflowMode,
    capabilities,
    startWorkflow: workflows.startWorkflow,
    launcher: options.launcher,
    commandHandover: commandHandover.authority,
    childSessions,
    resolveKey,
    authAdmission: authRuntime.sessionAuthAdmission,
    subscribeProfiles: (listener) => runtimeConfig.subscribe("profiles", listener),
    persistentProcesses: options.persistentProcesses,
    allowPersistentProcesses: effectivePersistent,
    recall: backgroundLane.recall,
  })
  // What the stop that disposes this composition says, read once that stop
  // reaches the supervisor. A teardown that no stop asked for, the rollback
  // of a startup that failed, knows nothing of the clients, so it keeps
  // every empty chat, as an executor whose service went away does.
  let clientsHold = true
  // An Interrupt or a close of a session at rest and the runtime's
  // continuation of it each take the session's turn here.
  const lanes = createKeyedLanes()
  // The workflows module stops and resumes launched workflows through the controller.
  const moduleHosts = composeModuleHosts([bindModuleHost(workflowLaunchHost, workflows)])
  const runtimeSupervisor = scope.own("runtime-supervisor", createRuntimeSupervisor({
    transcriptCache, sessionStore, manager, sessionOwnerPid, workflowHosts,
    directories,
    runtime, projectionReader, writer: eventWriter, sessionViewLoader,
    runnerCapabilities: () => runnerCapabilities,
    authProfileId: authRuntime.newSessionProfileId,
    onRunnerError,
    sessionStops: bindSessionStops({ hosts: moduleHosts, modules: moduleServices.services, reader: eventReader, projectionReader, writer: eventWriter, projectRoot, stateDir, read: manager.read, deliverNotification }),
    reconcileChildSessionCompletions: (parentSessionId, sweep) => reconcileChildSessionCompletions({
      parentSessionId,
      reader: eventReader,
      projectionReader,
      writer: eventWriter,
      ...sweep,
    }),
    lifecycle: { settleSessionStore: async (cause) => { await workflowHosts.disposeAll(cause); await scope.settle("session-store") }, settleAuthAdmission: () => scope.settle("auth-session-admission") },
    ...(served === undefined ? {} : { served: true, settleRecovery: served.settleRecovery }),
    beginStop: commandHandover.beginStop,
    stopModuleWork: moduleServices.stopForReplacement,
    keeper,
    lanes,
    clientsHold: () => clientsHold,
  }), (supervisor) => supervisor.disposeAll())
  startupTrace("runtime supervisor created")
  const roleProjection = composeRoleProtocolProjection(scope, { manager, bus, onProfilesChanged: (onChange) => runtimeConfig.subscribe("profiles", onChange), onAvailabilityMoved: (onMove) => getSharedProviderAvailability().subscribeRevision(onMove), onStored: eventStore.onStored, publish: bus.publish, reader: projectionReader, userDataRoot, capture: async (sessionId) => (await authRuntime.sessionAuthAdmission.admit(sessionId)).workflowDeps.captureProviderConnection(), definitions: runtimeDefinitions })
  const machineAccess = { directories, authDirectory: () => authRuntime.activeProfile().directory, runOwnedCommand: ownedCommandRunner(options.launcher) }

  const moduleProtocol = scope.own("module-protocol-runtimes", composeModuleProtocolRuntimes(installedModules(), {
    eventStore: eventReader,
    projectionReader,
    eventWriter,
    manager,
    sessionStore,
    interruptSession: (sessionId) => runtimeSupervisor.interruptSession(sessionId, "person"),
    sendChat: runtimeSupervisor.sendChat, definitions: runtimeDefinitions,
    // The module projection subscribed to the selection first, and it creates the services.
    onStored: eventStore.onStored, onSelectionChanged: (listener) => capabilities.onChange(() => { listener() }),
    publish: bus.publish,
    snapshotPosition: bus.snapshotPosition,
    hasLiveSession: projections.projection.hasLiveSession,
    openChatRunner,
    openCommandHost: async (sessionId) => await runtimeSupervisor.activateSession(sessionId, { forCommand: true }) ? sessionStore.get(sessionId)?.runner ?? undefined : undefined,
    background: backgroundLane.moduleSnapshot, backgroundQuery: backgroundLane.moduleQuery,
    modules: workflowRunOwner().protocolServices({ modules: moduleServices.services, projectRoot, controller: workflows, auth: authRuntime.workflowAuth, authStatus: authRuntime.authStatusProjection, supervisor: runtimeSupervisor, deletion: manager, bus, hosts: workflowHosts, startedAgents }),
  }, () => moduleSelection().enabledModuleIds, options.notify !== undefined), (owned) => { owned.dispose() })
  startupTrace("runtime frontend projection created")
  endModules()
  const endServices = beginStage("services")
  const deps = {
    ...projections,
    roleProjection,
    projectionReader,
    moduleProtocol,
    projectRoot,
    chatDefault: authRuntime.chatDefault.current,
    authStatusProjection: authRuntime.authStatusProjection,
    commandCatalog,
    commandUsage,
    mutationEvidence,
    backgroundIndex,
    modelAssignments: authRuntime.modelAssignments,
    backgroundLane,
    authProfileSelection: { ...authRuntime.authProfileSelection, settle: authRuntime.settle },
    authLogin,
    subscriptionSpendConsent: { mutate: authRuntime.mutateSubscriptionSpendConsent },
    providerModels: authRuntime.providerModels,
    scheduleCatalogRefresh: authRuntime.scheduleCatalogRefresh,
    servers: composeServerSetup({ auth: authRuntime, login: authLogin, config: runtimeConfig, resolveKey }),
    capabilities: moduleProjection,
    config: configProjection,
    gitAiAttribution,
    commandInvoke: createCommandInvokeService({
      ...machineAccess, catalog: commandCatalog, availability, moduleSelection, manager, sessionStore, supervisor: runtimeSupervisor, projectionReader, eventWriter,
      switchFast: createFastSwitch({ roles: roleProjection, assignments: authRuntime.modelAssignments }),
    }),
    doctorReport: () => doctorReport(machineAccess, moduleSelection(), runtimeConfig.snapshot()),
    runtimeSupervisor,
    warmTools: async () => { await (await import("../../../agent-runtime/tools/bash/policy/bash-parser.js")).warmBashParser() },
    publishReferences: async () => (await import("../../../../workflows/definitions/installer.js")).publishBundledReferences(userDataRoot, definitionCatalog),
    bus,
  } satisfies FlywheelAppServiceDeps
  startupTrace("runtime app-service deps created")
  // Acquired here, before this composition accepts a request: the durable
  // availability authority opens its file and creates an absent schema in the
  // composition lifecycle, so no client build and no selection pays for it.
  scope.own("provider-availability", acquireSharedProviderAvailability(userDataRoot, installedAccessProviderIds), () => disposeSharedProviderAvailability())
  startupTrace("runtime availability authority acquired")
  const client = createFlywheelAppService(deps)
  startupTrace("runtime app service created")
  moduleServices.start()
  void gitAiAttribution.check()
  // The startup summary is the composition's one default-level record.
  log.debug("runtime composition done", { projectRoot })

  const workSettlement = createRuntimeWorkSettlement({
    client, ...liveWorkSettlementOwners(workflowHosts, eventReader),
    // Workflow ids are session ids, so the launch tree holds workflows and their agents too.
    members: async (rootSessionId) => sessionSubtree(await heldSessionLineage(eventReader).replay(), rootSessionId),
    awaitAcceptedWork: runtimeSupervisor.awaitAcceptedWork,
    runningChildren: (sessionIds) => runningChildSessionIds(eventReader, sessionIds),
    keptSessions: keeper.agentSessions,
    pendingTurnSettlement: (sessionId) => { const entry = sessionStore.get(sessionId); return entry?.kind === "chat" ? entry.runner?.pendingTurnSettlement : undefined },
    backgroundWork: (sessionId) => sessionStore.get(sessionId)?.runner?.backgroundTasks,
    failed: (sessionId) => runtimeSupervisor.runtimeState(sessionId)?.kind === "failed",
    onLiveSessionRemoved: (listener) => onLiveSessionRemoved(eventReader, listener),
    requiresContinuation: async (sessionId, rootSessionId) => {
      const live = liveSessionControl(eventReader, sessionId)
      if (live && await live.state() === "interrupted") return true
      const host = workflowHosts.get(sessionId)
      if (host) return Boolean(await host.cut())
      const session = await manager.read(sessionId)
      if (!session) return false
      const end = (await readChatTurnEnd(projectionReader, session.conversationId))?.end
      return sessionId === rootSessionId ? isResumableTurnEnd(end) : end?.reason === "paused"
    },
  })
  const currentTotals = (sessionId: string) => projections.summaries.current([sessionId])
  const chatSettlement = scope.own("settlement-wake", serveChatSettlement({ client, settlement: workSettlement, currentTotals, bus,
    turnEnding: (sessionId) => { const entry = sessionStore.get(sessionId); return entry?.kind === "chat" ? entry.runner?.lastTurnEnding : undefined },
  }), (settlement) => { settlement.release() })
  const { "stop-runners": runnerOwners = [], "close-client-streams": clientStreamOwners = [] } = client.shutdown.owners

  const ownershipOwners = completeProjectExecutionOwnership(scope, {
    served: served !== undefined,
    stateReleaseResources: kernel.stateReleaseResources,
  })
  endServices()
  const durableStateOwner = requireShutdownOwner(ownershipOwners["flush-durable-state"] ?? [], "durable-state")
  const projectStateOwner = requireShutdownOwner(ownershipOwners["release-state"] ?? [], "project-state-generation")

  const dispatch = createSettledRuntimeDispatch({ manager, sessionStore, eventReader, client, supervisor: runtimeSupervisor })
  const continuing = { lanes, dispatch: client.dispatch, workflows, settled: projections.statusProjection.refresh }
  const savedWork = createSavedWorkContinuation({
    ...savedCommandSteps({ authority: commandHandover.authority, keep: commandHandover.keep, manager, supervisor: runtimeSupervisor }),
    continueCutWork: async (stopped) => served === undefined ? 0 : await continueOwedWork({ ...continuing, reader: eventReader, writer: eventWriter, manager, settle: served.settleRecovery, endSavedScripts: (work) => endSavedScriptsOf(commandHandover.authority, work), supervisor: runtimeSupervisor, stopped }),
    continueCapacityWaits: (signal) => continueCapacityWaits({ ...continuing, projectionReader, liveStore: eventReader, ledger: capacityWaits, signal }),
    capacityTime: capacityWaits.wakeAt, wakeModules: moduleServices.wake,
  })
  const tasks = createProjectTasks(moduleSelection, {
    directories: { ...directories, executionCwd }, launcher: options.launcher, models: authRuntime.prepareUnattendedDeps, accounting: { reader: projectionReader, writer: eventWriter },
    reload: definitionWatch.reloadNow, context: () => ({ availability: availability.snapshot(), services: moduleServices.services, disabledPromptSections: runtimeConfig.snapshot().config.disabled_prompt_sections }),
  })
  const replacement = createReplacementReport({
    projectRoot, projectLabel: options.projectLabel, client, sessionStore, runningWorkflows: workflowHosts.allIds,
    listActive: () => manager.listActive(), listForIds: (sessionIds) => manager.listForIds(sessionIds), runningChildren: () => liveChildRuns(eventReader), keptSessions: keeper.sessions,
    continuing: () => savedWork.running() || tasks.running(), onDraining: commandHandover.replacementBegan,
  })
  const shutdown: RuntimeShutdownRequest = {
    closeAdmission: () => {
      savedWork.stop()
      tasks.stop()
      capacityWaits.close()
      replacement.stop()
      // A run that this shutdown ends asks for a pass, as every run does.
      breadcrumbMaintenance.stop()
      subscriptionUsage.closeAdmission()
      subscriptionSpendConsentMaterializer.closeAdmission()
      moduleServices.closeAdmission()
      client.shutdown.closeAdmission?.()
    },
    owners: {
      ...client.shutdown.owners,
      "stop-runners": [
        shutdownOwner("project-tasks", tasks.settled),
        ...runnerOwners.filter((owner) => owner.owner !== "session-runners"),
        ...(ownershipOwners["stop-runners"] ?? []),
      ],
      "flush-durable-state": ownershipOwners["flush-durable-state"] ?? [],
      "dispose-availability": ownershipOwners["dispose-availability"] ?? [],
      "close-client-streams": [
        ...clientStreamOwners.filter((owner) => owner.owner !== "frontend-projection"),
        ...(ownershipOwners["close-client-streams"] ?? []),
      ],
      "release-state": ownershipOwners["release-state"] ?? [],
    },
  }

  return {
    bus,
    client: { ...client, dispatch, query: chatSettlement.query, runTask: tasks.run },
    startChatDefault: authRuntime.chatDefault.start,
    adoptBlankChat: runtimeSupervisor.adoptBlankChat,
    transports,
    shutdown,
    blockers: replacement.blockers,
    setReplacement: replacement.set,
    onBlockersChanged: replacement.onChange,
    continueSavedWork: savedWork.run,
    flushDurableState: () => durableStateOwner.settled(),
    prepareToolLibraries: () => backgroundClient.prepareToolLibraries(),
    releaseState: () => projectStateOwner.settled(),
    dispose: (stop) => {
      clientsHold = stop.clientsHold
      return runRuntimeShutdownBarrier(shutdown)
    },
  }
}

