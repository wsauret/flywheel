import { untrackedStores } from "./known/untracked-stores.js"
import { watch as watchDirectory, type FSWatcher } from "node:fs"
import { basename } from "node:path"
import { canonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import type { ReplacementBlocker } from "../executor/replacement-blockers.js"
import { createReplacementOwner, type ReplacementOwner } from "./replacement-owner.js"
import { createServiceRestart } from "./service-restart.js"
import { createServiceFont } from "./installation/service-font.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AccountDirectories, StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { LauncherContext } from "../../../infra/process-supervisor.js"
import type { PersistentProcessManager } from "../../../infra/supervision/persistent/persistent-process-manager.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createBackgroundLane } from "../../../infra/diagnostics/operation-log.js"
import { startupTrace } from "../../../infra/diagnostics/startup-trace.js"
import { createStartupTimeline } from "../../../infra/diagnostics/startup-timeline.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { accountHubKeyPath, accountProjectsDir, CURRENT_BUILD_LINK, globalConfigFile, projectWebTokenPath } from "../../../infra/platform/files/paths.js"
import { leftProjects, type ProjectId } from "../../../infra/projects/project-records.js"
import { ManagedRuntime, Layer, Redacted } from "effect"
import { RpcServer } from "effect/rpc"
import { layerMsgPack } from "../../../protocol/rpc/rpc-msgpack.js"

import type { RuntimeServiceState } from "../../../protocol/runtime/app-service-types.js"
import { RuntimeProtocolRpc } from "../../../protocol/rpc/runtime-protocol-schemas.js"
import { laneHoldsProject } from "../runtime/project-serving-lane.js"
import type { AccountProjectRegistry, AccountReleaseStore, CapacityWakeStore, ReleasedHandoffStore } from "./account-project-registry.js"
import { createAccountProjectClone } from "./project-management/account-project-clone.js"
import { createAccountService } from "./account-service.js"
import { claimSettledProject } from "../place/settle-project-place.js"
import { findLeftProjects } from "./projects/left-projects.js"
import { createProjectWakes } from "./projects/project-wakes.js"
import type { ServeHolds } from "./serve-lifetime.js"
import type { ListedChats, ListedChatsOptions } from "../projections/catalog/listed-chats.js"
import { createAccountSocketRouter } from "./connections/account-socket-router.js"
import { createBunRawSocketServer, singleSocketServer, type BunRawSocketConnection } from "./connections/bun-socket-rpc.js"
import type { ProjectServiceState } from "./projects/project-control-client.js"
import { createProjectControlRuntime, type ProjectControlRuntime, type ProjectControlRuntimeOptions } from "./projects/project-control-runtime.js"
import { createProcessorGovernor } from "../executor/processor-governor.js"
import { createConnectionHolds, createProjectRuntime, type ProjectRuntime } from "./projects/project-runtime.js"
import { runtimeHandlers, type RuntimeHandlerOptions } from "./connections/runtime-protocol-handlers.js"
import { runtimeProtocolSocketServer } from "./connections/runtime-protocol-socket-server.js"
import { openProjectOfClient, openProjectForLook } from "./connections/project-of-client.js"
import { webSocketServerLayer } from "./connections/web-socket-server.js"
import { createControlUiAssets, type ControlUiAssets } from "./web-serving/control-ui-assets.js"
import { serveControlUiStatic } from "./web-serving/control-ui-static.js"
import type { AccountHubOptions, Hub } from "./web-serving/hub.js"
import { startAccountWebAddresses, type AccountWebAddresses, type ProjectBrowserState } from "./account-web-addresses.js"
import { createAccountFeed } from "./connections/account-feed.js"
import { createProjectManagement } from "./project-management/project-management.js"
import { createProjectStates } from "./known/project-states.js"
import { loadOrCreateToken } from "./web-serving/token-auth.js"
import { composeRealmModuleSnapshot } from "../../module-contract/module-composition.js"
import { createAccountFileHints, createAccountModules, createAccountModuleServiceOwner, createProjectTaskRunner } from "./projects/account-module-services.js"
import { createRuntimeConfigOwner } from "../../config/runtime-config-owner.js"
import { createProcessBackgroundClient } from "../background/worker-background-client.js"
import { createProjectPicker } from "./project-management/project-picker.js"
import { createMaintenanceQueue } from "../background/runtime-maintenance-owner.js"
import { createStorageReclaims } from "./projects/project-storage.js"
import { createAccountUpdates, type AccountUpdates, type AccountUpdatesOptions } from "../../update/account-updates.js"
import { createBuildFallback, type FallbackBuild } from "../../update/build-fallback.js"
import type { ServiceSource } from "../../../infra/update/distribution/source-snapshot.js"
import { createRuntimeFaultReporting, type RuntimeFaultReporter } from "../executor/runtime-fault-reporting.js"

const log = Log.create({ service: "account-service-runtime" })
const PROJECT_IDLE_GRACE_MS = 30_000

interface ProjectRuntimeHolder { current?: ProjectRuntime }

interface ProjectComposition extends Pick<ProjectRuntime, "held" | "attended" | "watchAttended" | "holdClient" | "onEnd" | "dispose"> {
  readonly composition: ProjectControlRuntime
  readonly continues: boolean
  readonly browserState: ProjectBrowserState | undefined
  readonly openBrowser: () => Promise<string>
  readonly restorePhoneHold?: () => void
}

export interface AccountServiceRuntime {
  readonly ready: Promise<void>
  /** Begins the work that can convert durable state, once the service's
   *  start is confirmed (ARCH-RUNTIME-015): it admits project opens, starts the
   *  account module services, and starts the update coordinator. Until then
   *  the service listens and answers, and an open waits. A module service
   *  that cannot start is recorded and contained, so the service keeps
   *  serving without it, and the module states the failure where its state
   *  shows. A later call does nothing, and so does a call once disposal
   *  began. */
  readonly openAdmission: () => void
  /** Every blocker across every open project, as they stand now; empty means
   *  the whole account is idle. */
  readonly blockers: () => Promise<readonly ReplacementBlocker[]>
  /** The account's one replacement state and the requests that move it. */
  readonly replacement: ReplacementOwner
  /** Opens each project that an earlier service of this lane left with work
   *  to continue or a surface to serve again, with no client attached. Runs
   *  after the service is listening and never delays an attach. Each project
   *  is retried until it has continued. Never rejects. */
  readonly openLeftProjects: () => Promise<void>
  /** States what every project's clients should know about this service,
   *  in place of what it stated before (ARCH-PROTOCOL-025). The start of the installed
   *  service states its crash loop and the loop's end (ARCH-RUNTIME-042). */
  readonly reportService: (state: RuntimeServiceState) => void
  /** Stops the lane listener at once, which removes its socket path, and
   *  ends every admitted connection; what they started settles in the
   *  drain. The stop path calls it before it withdraws the identity record,
   *  because nothing may remove the socket path after that: a successor can
   *  bind the path as soon as nothing listens. Each project a client holds
   *  as it withdraws stays held until the project has stopped, because
   *  every client it disconnects attaches again. */
  readonly withdraw: () => void
  readonly dispose: () => Promise<void>
}

export interface AccountServiceRuntimeOptions extends AccountDirectories {
  /** The lane this service serves: its rendezvous, hub port, and remote identity. */
  readonly lane: ServeLane
  readonly socketPath: string
  readonly credential: Redacted.Redacted<string>
  readonly launcher: LauncherContext
  readonly persistentProcessManager: PersistentProcessManager
  readonly allowPersistentProcesses: boolean
  readonly workerUrl: string
  /** The state Worker that the serve command started before this runtime
   *  loaded; the first project open takes it. The serve command owns it and
   *  disposes a Worker that no open took. */
  readonly stateStandby?: ProjectControlRuntimeOptions["stateStandby"]
  readonly registry: AccountProjectRegistry & ReleasedHandoffStore & CapacityWakeStore & AccountReleaseStore
  readonly version: string
  /** How long a project stays open after its last client leaves. A shorter
   *  override also bounds the grace of the session holds of a client that
   *  left, which otherwise keeps its project open for twenty minutes, so a
   *  harness and the development lane close projects as soon as they ask. */
  readonly projectIdleGraceMs?: number
  /** Decides whether this service can retire after a newer installed build activates. */
  readonly retireIfSuperseded: (beforeRetire?: () => Promise<void>) => Promise<"busy" | "retiring">
  /** Answers a client's cutover request, which only the router receives. It
   *  weighs the build as `retireIfSuperseded` does and, for a dev service,
   *  its checkout's source, which the activation watch never weighs. */
  readonly answerCutover: (beforeRetire?: () => Promise<void>) => Promise<"busy" | "retiring">
  /** Begins this service's stop path once a requested replacement has no blockers left. */
  readonly retire: () => void
  /** Why nothing would start a successor once this service retires, in
   *  words a person reads, or undefined when its service manager or this
   *  service itself does. A person's restart from a client that cannot start
   *  a service is refused with this reason. */
  readonly restartRefusal: () => string | undefined
  /** Told how many connections the service admitted and how many projects are open. */
  readonly holds?: ServeHolds
  readonly startHub?: (options: AccountHubOptions) => Hub
  /** The web client's files, in place of the ones this runtime locates or,
   *  from a source checkout, builds. A harness supplies them to control how
   *  long the build takes. */
  readonly clientAssets?: ControlUiAssets
  /** Composes the account's update coordinator, which this runtime starts
   *  once its admission opens and disposes with itself. */
  readonly createUpdates?: (options: AccountUpdatesOptions) => AccountUpdates
  readonly prepareProject: (directories: StartupDirectories) => Promise<void>
  /** This service's login shell PATH, which every project executor is told (ARCH-RUNTIME-045). */
  readonly loginShellPath: ProjectControlRuntimeOptions["loginShellPath"]
  /** The snapshot a dev service runs from, and the refused source its entry
   *  ran the proved snapshot in place of (ARCH-DISTRIBUTION-030). Absent for a service
   *  that runs no snapshot. */
  readonly source?: Pick<ServiceSource, "snapshot" | "refusedSource">
}

/** Production account placement: one listener owns account admission, while
 * each accepted socket gets a fresh RPC protocol bound to its selected project
 * composition. No protocol layer or inbound stream is shared across clients. */
export async function createAccountServiceRuntime(options: AccountServiceRuntimeOptions): Promise<AccountServiceRuntime> {
  const backgroundClient = createProcessBackgroundClient({ workerUrl: options.workerUrl, logHome: { userDataRoot: options.userDataRoot }, rebuildsSummaries: true, countsReads: true })
  // Startup maintenance runs off the account's event loop, one project's job
  // at a time, and each job writes through its project's state Worker (ARCH-RUNTIME-044).
  const maintenance = createMaintenanceQueue({ workerUrl: options.workerUrl, guardian: options.launcher.guardian })
  // Update work is account-wide, so the account runs it once, with or without
  // an open project, and every project serves its one view (ARCH-RUNTIME-043).
  const updates = (options.createUpdates ?? createAccountUpdates)({
    userDataRoot: options.userDataRoot,
    accountHome: options.accountHome,
    workerUrl: options.workerUrl,
    guardian: options.launcher.guardian,
    ...(options.source?.refusedSource === undefined ? {} : { refusedSource: options.source.refusedSource }),
  })
  // Processor admission is machine-wide, so the account owns the one governor
  // and every executor generation of every project joins it (ARCH-TOOLS-051).
  const processorGovernor = createProcessorGovernor()
  const run = ownedCommandRunner(options.launcher.scope)
  const assets = options.clientAssets ?? createControlUiAssets({ run })
  // The service's report about itself is one value for the account, and every
  // open project serves it and publishes each change.
  const serviceListeners = new Set<(state: RuntimeServiceState) => void>()
  const accountModulesStarted = Promise.withResolvers<void>()
  const reportFault: RuntimeFaultReporter = async (fault, stateDir) => {
    await accountModulesStarted.promise
    const results = await Promise.all(accountModules.services().map((service) => service.reportFault?.(fault, stateDir)))
    return results.find((result) => result !== undefined)
  }
  const faultReporting = createRuntimeFaultReporting<RuntimeServiceState>({
    initial: { kind: "serving" }, report: reportFault,
    publish: (state) => { for (const listener of serviceListeners) listener(state) },
  })
  // The account module services start only once admission opens. Every open
  // project hands this one report of them to its own modules.
  const accountModules = createAccountModules()
  // The one replacement state for the account. Its blockers are read from
  // every project slot: a project still opening is itself a blocker, an open
  // one answers from its composition, and a closing or failed one holds nothing.
  const replacement = createReplacementOwner({ blockers: () => blockers(), retire: options.retire })
  // A person's restart from a web client moves the service through the same
  // owner as the terminal's restart.
  const serviceReport: ProjectServiceState = {
    state: faultReporting.state,
    subscribe: (listener) => { serviceListeners.add(listener); return () => { serviceListeners.delete(listener) } },
    ...createServiceRestart({ lane: options.lane, refusal: options.restartRefusal, replacement }),
    ...createServiceFont({ accountHome: options.accountHome, userDataRoot: options.userDataRoot }, { run }),
  }
  // The build this service runs proves itself when an executor of any
  // project reports ready, and leaves through the replacement owner when its
  // executors cannot open (ARCH-DISTRIBUTION-024).
  const fallbackBuild: FallbackBuild | undefined = options.lane === "installed"
    ? { lane: "installed", userDataRoot: options.userDataRoot }
    : options.source?.snapshot === undefined ? undefined : { lane: "dev", snapshot: options.source.snapshot }
  const buildProof = fallbackBuild === undefined ? undefined : createBuildFallback({ build: fallbackBuild, request: (trigger) => replacement.request(trigger) })
  const blockers = async (): Promise<readonly ReplacementBlocker[]> => {
    const reports = await Promise.all([...projects.slots()].map(async ([id, slot]): Promise<readonly ReplacementBlocker[]> => {
      if (slot.state === "opening") {
        const { root, label } = options.registry.entry(id)
        return [{ projectRoot: root, projectLabel: label, reason: "opening" }]
      }
      if (slot.state === "open") return slot.runtime.composition.blockers()
      return []
    }))
    return reports.flat()
  }
  const awakeForPhone = (id: ProjectId): boolean => accountModules.services().some((service) => service.phoneKeepAwake?.held(id) === true)
  // Every client that attaches uses the project, also one that was open
  // already, so the last use never waits for the next open. A reconnect counts
  // as an attach, and the registry coalesces the ones that follow at once.
  const uses = createBackgroundLane(log, "project use")
  const recordUse = (id: ProjectId): void => { uses.runInBackground("record", () => { options.registry.recordUse(id) }) }
  const withdrawn = new AbortController()
  // What a project saved continues with no person's action (ARCH-SESSIONS-039):
  // the wake opens the project, and its executor continues the work.
  const wakes = createProjectWakes({
    lane: options.lane,
    store: options.registry,
    wake: async (id, capacityAt) => {
      // A project that a person ended owes nothing any more.
      const still = options.registry.find(id)
      if (still === undefined) return { owed: false, at: null, next: null }
      const project = await projects.open(id, "saved work")
      const result = await project.composition.continueSavedWork(capacityAt)
      if (project.continues && project.browserState?.kind !== "ready") await project.openBrowser()
      return result
    },
  })
  const clientIdentity = async (): Promise<string | undefined> => {
    const client = await assets.settle()
    return client.kind === "resolved" ? client.identity : undefined
  }
  const handlerOptions: RuntimeHandlerOptions = { version: options.version, clientIdentity }
  /** The protocol of one project for the connections of the `SocketServer` that it is given. */
  const projectProtocol = (composition: ProjectControlRuntime) => Layer.fresh(RpcServer.layer(RuntimeProtocolRpc)).pipe(
    Layer.provide(runtimeHandlers(composition, log, handlerOptions)),
    Layer.provide(Layer.fresh(runtimeProtocolSocketServer)),
    Layer.provide(layerMsgPack),
  )
  // Creates a project from a repository a paired device names; the account
  // service opens it as it opens any other.
  const projectClone = createAccountProjectClone({
    projectsRoot: accountProjectsDir(options.accountHome),
    registry: options.registry,
    run,
    searchPath: () => options.loginShellPath.current(),
  })
  // Created with the account service, which starts its addresses at once.
  // The account service starts the hub as it is created, before any open runs.
  let webAddresses!: AccountWebAddresses
  const forgotten = (id: ProjectId) => { webAddresses.release(id) }
  const known = createProjectStates({ service: () => projects, registry: options.registry, forgotten })
  const storageReclaims = createStorageReclaims({ projects: () => projects, maintenance })
  const releases = options.registry.projectReleases(options.lane)
  const projects = createAccountService<ProjectComposition>({
    releases, forgotten,
    reserveIdle: (project) => project.composition.reserveIdle(),
    laneHeld: (id, includeRecovery) => laneHoldsProject(options.registry.folders(id).stateDir, options.lane, includeRecovery),
    selectDirectories: options.registry.directories, isAt: options.registry.isAt,
    claimProject: (id) => claimSettledProject(options, () => options.registry.present(id), options.lane, { run, buildProven: async () => await buildProof?.proven() ?? false, settle: maintenance.settlePlace, finishLeft: maintenance.finishLeft }),
    recordTrustedAttach: options.registry.register,
    openProject: async (id, directories, onStartupStep, claim, own) => {
      const { projectRoot } = directories
      const timeline = createStartupTimeline({
        owner: "account-project",
        context: { projectId: id, projectRoot, pid: String(process.pid) },
        stages: ["defaults", "module-preparation", "control-runtime", "transports"],
      })
      let endStage: ((outcome?: "ready" | "failed" | "incomplete") => void) | undefined
      try {
      startupTrace("project open start")
      endStage = timeline.begin("defaults")
      onStartupStep({ step: "project" })
      await options.prepareProject(directories)
      endStage()
      startupTrace("project prepared")
      endStage = timeline.begin("module-preparation")
      onStartupStep({ step: "project-module-preparation" })
      await Promise.all(accountModules.services().map((service) => service.prepareProject?.(id)))
      endStage()
      startupTrace("project modules prepared")
      endStage = timeline.begin("control-runtime")
      const runtimeHolder: ProjectRuntimeHolder = {}
      const composition = await createProjectControlRuntime({
        projectId: id,
        directories,
        onStartupStep,
        launcher: options.launcher,
        persistentProcesses: options.persistentProcessManager,
        allowPersistentProcesses: options.allowPersistentProcesses,
        workerUrl: options.workerUrl,
        ...(options.stateStandby === undefined ? {} : { stateStandby: options.stateStandby }),
        createBackgroundClient: () => backgroundClient.acquire(directories),
        registry: options.registry,
        version: options.version,
        continues: claim.continues,
        // A surface that holds the project redials its own address, so the
        // next service serves the project again also with no work to continue.
        onSavedWork({ cut, commands }) {
          const release = releases.read(id)
          // The next service resumes a pending check with the work. A
          // committed release leaves no wake just for attached clients.
          const held = release === "waiting" || (release === undefined && runtimeHolder.current?.held())
          claim.leave(cut || commands || held ? (release !== "released" && awakeForPhone(id) ? { awakeForPhone: true } : {}) : undefined)
          // An idle close can meet a turn that starts in the same moment, such
          // as one that a finished command wakes, and cut it. The wake opens
          // the project again once it has closed; a stopping service wakes none.
          if (cut && release !== "released") wakes.wake(id)
        },
        replacement: {
          state: () => replacement.state,
          changed: replacement.refresh,
        },
        // Until the project runtime exists, no hold can be registered, and a
        // stop then, such as the rollback of a failed open, knows nothing of
        // the client that asked for the project, so it keeps every empty
        // chat (ARCH-RUNTIME-024).
        clientsHold: () => releases.read(id) !== undefined || (runtimeHolder.current?.held() ?? true),
        sessionHolds: { holdProject: () => runtimeHolder.current?.holdIfOpen(), projectIdleGraceMs: options.projectIdleGraceMs },
        webClient: assets.settle,
        updates,
        service: serviceReport,
        reportFault: (error) => reportFault(error, directories.stateDir),
        readServiceFaultReport: faultReporting.failedReport,
        accountModules,
        loginShellPath: options.loginShellPath,
        processorAdmission: processorGovernor,
        wakes: {
          wake: () => { wakes.wake(id) },
          report: (at) => wakes.report(id, at),
          rearm: () => { wakes.rearm(id) },
        },
        maintenance,
        storageReclaim: storageReclaims.host(id, directories),
        ...(buildProof === undefined ? {} : { buildProof }),
      })
      endStage()
      startupTrace("project control runtime created")
      const connectionHolds = () => createConnectionHolds(() => projectRuntime.holdClient(), () => { recordUse(id) })
      const holdWebClients = connectionHolds()
      let browser: ManagedRuntime.ManagedRuntime<never, never> | undefined
      let browserStart: Promise<string> | undefined
      let browserState: ProjectBrowserState | undefined
      let browserClosing = false
      let transportStart: Promise<void> | undefined
      let restoringPhoneHold: Promise<void> | undefined
      const projectRuntime = createProjectRuntime({
        projectRoot,
        idleGraceMs: options.projectIdleGraceMs ?? PROJECT_IDLE_GRACE_MS,
        blockers: () => composition.blockers(),
        async onIdle() {
          // A pending release needs fresh proof of idle. Do not let the
          // ordinary reaper close on an earlier report while it waits.
          if (releases.read(id) === "waiting") projectRuntime.liveWorkChanged()
          else await projects.close(id, "idle")
        },
        async closeEndpoint() {
          browserClosing = true
          await restoringPhoneHold
          await browserStart?.catch(() => {})
          await browser?.dispose()
          holdWebClients(0)
        },
        async closeTransports() {
          await transportStart?.catch(() => {})
          await composition.transports.dispose()
        },
        async runShutdownBarrier() {
          const result = await composition.dispose()
          if (result.kind === "settled") return
          throw new AggregateError(result.failures.map((failure) => failure.error), `Project shutdown blocked in ${result.phase}`)
        },
      })
      runtimeHolder.current = projectRuntime
      const ensureTransports = (): Promise<void> => {
        transportStart ??= composition.transports.serve((_kind, listener) => {
          const holdClients = connectionHolds()
          const transport = ManagedRuntime.make(projectProtocol(composition).pipe(Layer.provide(listener(holdClients))))
          return {
            ready: transport.context().then(() => {}),
            async dispose() {
              try {
                await transport.dispose()
              } finally {
                holdClients(0)
              }
            },
          }
        })
        return transportStart
      }
      const openBrowser = (): Promise<string> => {
        if (browserClosing) return Promise.reject(new Error("Project browser endpoint is closing"))
        browserStart ??= (async () => {
          browserState = undefined
          const { address } = options.registry.entry(id)
          const webToken = await loadOrCreateToken(projectWebTokenPath(options.userDataRoot, address.name))
          let webPort: number | undefined
          // The account answered at this address while the project slept;
          // the endpoint takes it over now.
          webAddresses.release(id)
          const endpoint = ManagedRuntime.make(projectProtocol(composition).pipe(Layer.provide(webSocketServerLayer({
            lane: options.lane,
            released: () => projects.released(id),
            token: webToken, port: address.port,
            accountResponse: (request, origin) => webAddresses.accountResponse(id, request, origin),
            staticResponse: (request) => serveControlUiStatic(request, assets.prepare(), options.lane),
            onListening: (listening) => { webPort = listening.port },
            onConnectionCountChanged: holdWebClients,
          }))))
          browser = endpoint
          try {
            await Promise.all([endpoint.context(), ensureTransports()])
            if (webPort === undefined) throw new Error("Project browser listener did not publish its port")
            if (browserClosing) throw new Error("Project browser endpoint is closing")
            return `http://127.0.0.1:${webPort}/#token=${encodeURIComponent(webToken)}`
          } catch (cause) {
            await endpoint.dispose()
            if (browser === endpoint) browser = undefined
            throw cause
          }
        })().then((link) => {
          browserState = { kind: "ready", link }
          return link
        }, (cause: unknown) => {
          browserStart = undefined
          if (!browserClosing) {
            browserState = { kind: "failed", error: `Browser endpoint could not start: ${errorMessage(cause)}` }
            log.warn("project browser endpoint failed", {
              projectId: id,
              kind: cause instanceof Error ? cause.name : typeof cause,
              code: cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined,
            })
          }
          throw cause
        })
        return browserStart
      }
      const project: ProjectComposition = {
        ...projectRuntime,
        composition, continues: claim.continues,
        get browserState() { return browserState },
        openBrowser,
        ...(claim.awakeForPhone ? { restorePhoneHold: () => {
          restoringPhoneHold = accountModulesStarted.promise
            .then(async () => { await Promise.all(accountModules.services().map((service) => service.phoneKeepAwake?.hold(id))) })
            .catch((error: unknown) => { log.warn("the phone hold could not be restored", { projectId: id, error: errorMessage(error) }) })
        } } : {}),
      }
      own(project)
      endStage = timeline.begin("transports")
      onStartupStep({ step: "project-transports" })
      await ensureTransports()
      endStage()
      composition.admitDeferredWork()
      timeline.foregroundReady()
      // Browser serving belongs to the open project, but its startup never
      // gates terminal admission. closeEndpoint joins this owned attempt.
      void openBrowser().catch(() => {})
      timeline.finish()
      return project
      } catch (error) {
        endStage?.("failed")
        timeline.finish("failed", error)
        throw error
      }
    },
    startHub: (service): AccountWebAddresses => (webAddresses = startAccountWebAddresses({
      lane: options.lane, hubKeyPath: accountHubKeyPath(options.userDataRoot, options.lane), service, registry: options.registry, known, assets,
      projectOffers: (caller) => picker(`browser:${caller}`),
      serveWeb: (write, closed): Promise<void> => feed.serveWeb(write, closed), ...(options.startHub ? { startHub: options.startHub } : {}),
    })),
  })
  const picker = createProjectPicker(options.accountHome, options.registry, projects, { userDataRoot: options.userDataRoot, lane: options.lane, backgroundClient })
  const follow = (project: ProjectComposition, following: ListedChatsOptions): ListedChats => project.composition.client.followListedChats(following)
  const feed = createAccountFeed({ known, service: projects, follow, closedProjects: untrackedStores(backgroundClient.closedProjects, options.userDataRoot, options.registry, run) })
  // A composition that fails after the hub started must not leave the hub
  // bound, able to request an open, while the failed start exits, nor keep
  // the watch it opened.
  let accountRootWatcher: FSWatcher | undefined
  const accountFiles = createAccountFileHints()
  try {
    // A malformed, refused, or unreadable flywheel.toml degrades the way a live
    // edit does: the service starts on defaults (or keeps the last valid
    // values) and each project publishes the malformed status to its clients.
    // The account's one directory watch below drives the rereads.
    const accountConfigOwner = await createRuntimeConfigOwner({ userDataRoot: options.userDataRoot, watch: false })
    let accountConfig = accountConfigOwner.snapshot().config
    let accountModulesAdmitted = false
    // Each step runs after the one before it settles, and a step that fails is
    // recorded and contained: the service keeps serving without its modules.
    const accountModuleReconciliation = createBackgroundLane(log, "account module")
    const applyToAccountModules = (step: () => void | Promise<void>): void => { accountModuleReconciliation.runInBackground("configuration", step) }
    // A module whose service cannot start is recorded once for that start, and
    // its fault stays in the report until a start of it succeeds.
    const accountModuleOwner = createAccountModuleServiceOwner({
      userDataRoot: options.userDataRoot, version: options.version,
      projectOffers: (caller) => picker(`device:${caller}`),
      webClient: assets.settle, webSessions: { serve: feed.serveWeb, forget: known.forget, setProjectColor: known.setProjectColor },
      registry: options.registry, projects, projectClone,
      launcher: options.launcher,
      configOwner: accountConfigOwner,
      onAccountFile: accountFiles.onAccountFile,
      runProjectTask: createProjectTaskRunner({ open: async (projectRoot) => (await projects.open(options.registry.open(projectRoot).id, "module task")).composition, stopping: withdrawn.signal }),
      onStartFailure: (module, error) => log.warn("account module configuration could not be applied", { module, error: errorMessage(error) }),
    })
    const startAccountModules = async (): Promise<void> => {
      accountModulesAdmitted = true
      const start = await accountModuleOwner.reconcile(composeRealmModuleSnapshot({ moduleIds: accountConfig.modules }), accountConfig)
      accountModules.started(start)
      accountModulesStarted.resolve()
    }
    const accountConfigName = basename(globalConfigFile(options.userDataRoot))
    // Before admission opens, a changed configuration is recorded and starts
    // nothing; the start at admission reads it.
    const reconcileAccountModules = async (): Promise<void> => {
      accountConfig = (await accountConfigOwner.refresh()).config
      if (accountModulesAdmitted) await startAccountModules()
    }
    // The account process's one watch on its data root. A hint that names the
    // account config file fans out to every account-level reader, and each
    // rereads the file itself (ARCH-RUNTIME-058): the module services, and the update
    // coordinator's policy, so an edit made anywhere reaches the update view
    // without a check. A hint that names the `current` link starts the
    // retirement decision at once, so an activated build replaces this service
    // without a client's cutover or the build tick (ARCH-RUNTIME-031). Each
    // hint also goes to the module service that reads the file it names.
    accountRootWatcher = watchDirectory(options.userDataRoot, (_event, filename) => {
      accountFiles.heard(filename)
      if (filename === null) return
      if (String(filename) === CURRENT_BUILD_LINK) {
        void options.retireIfSuperseded().catch((error: unknown) => {
          log.warn("the activated build could not be checked; the build tick checks it again", { error: errorMessage(error) })
        })
        return
      }
      if (String(filename) !== accountConfigName) return
      updates.refreshPolicy()
      applyToAccountModules(reconcileAccountModules)
    })
    const bindings = new Map<BunRawSocketConnection, ManagedRuntime.ManagedRuntime<never, never>>()
    const bindingDisposals = new Set<Promise<void>>()
    // A socket holds the service from the moment its attach is admitted until
    // it closes, whatever it asked for. A liveness probe connects and closes
    // without a preface, and a client's launcher probes about a second before
    // the client itself attaches; counting the probe as a hold ended the dev
    // lane's startup grace and started its idle clock, which retired the
    // service before the client arrived. Holding only once a request was
    // answered let a source runtime's first client, whose answer waits on the
    // web client build, see the service retire under it.
    const admitted = new Set<BunRawSocketConnection>()
    const publishHolds = (): void => { options.holds?.setConnectionCount(admitted.size) }
    const management = createProjectManagement({
      userDataRoot: options.userDataRoot, accountHome: options.accountHome, registry: options.registry, projects, states: known, follow, maintenance, run, stopping: withdrawn.signal,
      blockers: (project) => project.composition.blockers(),
      ended: (id) => {
        webAddresses.release(id)
        uses.runInBackground("end", () => wakes.report(id, null))
      },
    })
    const router = createAccountSocketRouter<BunRawSocketConnection>({
      credential: options.credential,
      canonicalizeProjectRoot: canonicalPathWithMissingTail,
      send: async (connection, bytes) => { await connection.send(bytes) },
      admitted: (connection) => {
        admitted.add(connection)
        publishHolds()
      },
      answerCutover: options.answerCutover,
      answerRestart: (beforeRetire) => replacement.request({ kind: "restart requested" }, beforeRetire),
      client: assets.settle,
      browserLink: () => webAddresses.hubLink(),
      confirmEnded: management.confirmEnded,
      moduleRequest: async (module, request, answer, signal) => {
        await accountModulesStarted.promise
        await accountModuleOwner.serveRequest(module, request, answer, signal)
      },
      feed: feed.serve,
      projectOffers: (caller) => picker(`terminal:${caller}`, true),
      projectRows: management.rows.serve,
      projectAct: management.act,
      forgetProject: known.forget,
      openProject: async (folder, intent, connection, onStartupStep) => {
        const { id, project } = intent === "look" ? openProjectForLook(options.userDataRoot, options.registry, folder, projects) : await openProjectOfClient(options.userDataRoot, options.registry, folder, (named) =>
          projects.open(named, folder.explicitOpen === true ? "explicit open" : intent === "browser" ? "browser" : "client attach", onStartupStep))
        // The socket's handlers serve this composition alone, so the socket
        // ends when the project closes, as for Reclaim storage while a client
        // holds it. Its client then attaches again and meets the next open.
        // A look neither holds the project nor counts as a use of it.
        const releaseProject = (intent === "look" ? project.onEnd : project.holdClient)(() => connection.close())
        if (intent !== "look") recordUse(id)
        if (intent === "browser") {
          try {
            await project.openBrowser()
            await assets.openable()
            return {
              receive: async () => {},
              release: releaseProject,
            }
          } catch (error) {
            releaseProject()
            throw error
          }
        }
        const protocol = ManagedRuntime.make(projectProtocol(project.composition).pipe(Layer.provide(singleSocketServer(options.socketPath, connection))))
        bindings.set(connection, protocol)
        try {
          await protocol.context()
        } catch (error) {
          bindings.delete(connection)
          releaseProject()
          await protocol.dispose()
          throw error
        }
        return {
          receive: (bytes) => connection.receive(bytes),
          release: () => {
            releaseProject()
            bindings.delete(connection)
            const disposal = protocol.dispose().finally(() => bindingDisposals.delete(disposal))
            bindingDisposals.add(disposal)
          },
        }
      },
    })
    // A project holds the serve from the moment its open is accepted until its
    // slot is gone; a failed open that kept no runtime holds nothing. Every slot
    // change can move the account's blockers, so the owner is told.
    const heldProjects = new Set<ProjectId>()
    projects.watch((id, slot) => {
      if (slot?.state === "open") slot.runtime.restorePhoneHold?.()
      if (slot === undefined || (slot.state === "failed" && slot.runtime === undefined)) heldProjects.delete(id)
      else heldProjects.add(id)
      options.holds?.setProjectCount(heldProjects.size)
      replacement.refresh()
    })
    // The owner's state reaches every open project's executor on each change;
    // a project that opens later hears it when its executor becomes ready.
    replacement.subscribe(() => {
      for (const slot of projects.slots().values()) if (slot.state === "open") slot.runtime.composition.syncReplacement()
    })
    const server = createBunRawSocketServer({
      path: options.socketPath,
      onOpen: () => {},
      onData: async (connection, bytes) => {
        if ((await router.receive(connection, bytes)) === "rejected") connection.close()
      },
      onClose: (connection) => {
        router.close(connection)
        if (admitted.delete(connection)) publishHolds()
      },
    })
    // A client that the withdrawal disconnects attaches again, to the next
    // service or to this one's next start, and its tabs show what they showed.
    // So each project a client holds as the service withdraws stays held until
    // it has stopped, and its executor's stop keeps an empty chat for each such
    // tab (ARCH-RUNTIME-024, PI-INTERACTION-075). A project that no client holds stops as it sleeps.
    let withdrawalHolds: readonly (() => void)[] | undefined
    const withdraw = (): void => {
      withdrawn.abort()
      void feed.dispose()
      wakes.dispose()
      withdrawalHolds ??= [...projects.slots().values()].flatMap((slot) => slot.state === "open" && slot.runtime.held() ? [slot.runtime.holdClient()] : [])
      server.close()
    }
    return {
      ready: server.ready,
      openAdmission() {
        if (!projects.openAdmission()) return
        applyToAccountModules(startAccountModules)
        wakes.start()
        feed.start()
        // A deletion that the last service did not finish. The open of a folder that such an end still concerns finishes it itself.
        if (leftProjects(options.userDataRoot).length > 0) uses.runInBackground("end", () => maintenance.finishLeft(options.userDataRoot))
        // The first check waits for the coordinator's own deferral, so neither
        // a first attach nor a first frame waits on it.
        updates.start(accountConfigOwner)
      },
      blockers,
      replacement,
      openLeftProjects: () => findLeftProjects({
        lane: options.lane, registry: options.registry, signal: withdrawn.signal,
        found: (id) => {
          // Join an opening slot so a failed open still gets the wake's retry.
          if (projects.state(id) !== "open" && !projects.released(id)) wakes.wake(id)
        },
      }),
      reportService: (state) => { faultReporting.update(state) },
      withdraw,
      async dispose() {
        // Withdraw before draining: the lane listener, the hub address, and
        // admission go first so a successor can start while bindings, module
        // services, and projects settle.
        withdraw()
        accountModulesStarted.resolve()
        await faultReporting.dispose()
        replacement.dispose()
        // Update work settles beside the drain, and disposal joins it whatever
        // the drain does, so no install or collection outlives the service.
        const updatesSettled = updates.dispose().catch((error: unknown) => {
          log.warn("account update work did not settle cleanly", { error: errorMessage(error) })
        })
        try {
          projects.closeAdmission()
          accountRootWatcher?.close()
          // A clone in progress stops with the service; its folder goes with it.
          await projectClone.dispose()
          await accountModuleReconciliation.settled()
          await server.dispose()
          await feed.dispose()
          await Promise.all([...bindings.values()].map((binding) => binding.dispose()))
          await Promise.all(bindingDisposals)
          bindings.clear()
          await projects.dispose()
          await maintenance.dispose()
          await backgroundClient.dispose()
          await accountModuleOwner.dispose()
        } finally {
          for (const release of withdrawalHolds ?? []) release()
          // Each closed generation continued its own containers; this
          // continues whatever a drain that failed left held.
          processorGovernor.dispose()
          await updatesSettled
          await uses.settled()
        }
      },
    }
  } catch (error) {
    projects.closeAdmission()
    accountRootWatcher?.close()
    processorGovernor.dispose()
    throw error
  }
}
