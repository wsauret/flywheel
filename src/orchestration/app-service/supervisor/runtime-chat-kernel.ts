import { ManagedRuntime } from "effect"
import { EventReaderService, EventStoreLive, EventStoreService, EventStoreWriterLaneService, EventStoreWriterService, type EventStoreRuntime, type RuntimeEventState } from "../../../infra/substrate/store/event-store-effect.js"
import type { ProjectDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { loggedOperation } from "../../../infra/diagnostics/operation-log.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { prepareWorkspaceState } from "../../workspace-state/workspace-state.js"
import { createSessionManager, type SessionManager } from "../../session/manager.js"
import { startHistoryCorrectionPass } from "../../session/conversation/tree/conversation-history-correction-pass.js"
import { createSessionStore } from "../../session-store/store.js"
import type { SessionStore } from "../../session-store/types.js"
import { workflowRunOwner } from "../../module-contract/module-catalog.js"
import type { WorkflowHosts } from "../../workflow-host/host-collection.js"
import { childSessionProjectionAttachment } from "../../session-store/child-session-projection.js"
import type { RuntimeOwnership } from "../runtime/runtime-ownership.js"
import { startupTrace } from "../../../infra/diagnostics/startup-trace.js"
import { createRuntimeUiBus, type RuntimeUiBus } from "../projections/runtime-ui-bus.js"
import type { RuntimeUiPatch } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import { createTranscriptProjectionCache, type TranscriptProjectionCache } from "../projections/output/transcript-projection-cache.js"
import { createFrontendProjections } from "../projections/frontend-projections.js"
import type { RuntimeBackgroundLane } from "../background/runtime-background-lane.js"
import { createCommandKeeper, type CommandKeeper } from "../runtime/command-keeper.js"
import { refreshOpenChatDisplay } from "./actor/session-reactivation.js"
import { boundedEvidenceReader } from "../../session/history/bounded-evidence.js"

const log = Log.create({ service: "runtime-chat-kernel" })

export interface RuntimeChatKernel {
  readonly stateReleaseResources: readonly string[]
  readonly runtime: EventStoreRuntime
  readonly eventReader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly eventStore: RuntimeEventState
  readonly eventWriter: AsyncEventWriter
  readonly manager: SessionManager
  /** The pid of the process whose `manager` writes the sessions' owner records. */
  readonly sessionOwnerPid: number
  readonly sessionStore: SessionStore
  readonly workflowHosts: WorkflowHosts
  /** The host of the handed-over commands no session host holds; the runtime
   *  supervisor's stop closes it. */
  readonly keeper: CommandKeeper
  readonly bus: RuntimeUiBus<RuntimeUiPatch>
  readonly transcriptCache: TranscriptProjectionCache
  readonly projections: Awaited<ReturnType<typeof createFrontendProjections>>
}

/** Opens the durable state needed to materialize and write a chat before optional
 * runtime services start. The caller's ownership ledger remains the single
 * shutdown authority for every resource acquired here. */
export async function createRuntimeChatKernel(
  directories: ProjectDirectories & { readonly executionCwd: string },
  scope: RuntimeOwnership,
  backgroundLane: RuntimeBackgroundLane,
): Promise<RuntimeChatKernel> {
  const workspaceState = scope.own("workspace-state-generation", prepareWorkspaceState(directories), (state) => { state.generation.release() })
  log.info("runtime workspace prepared", { dbFile: workspaceState.dbFile })
  startupTrace("runtime workspace prepared")

  const runtime = scope.own("event-store-runtime", ManagedRuntime.make(EventStoreLive(workspaceState.dbFile, boundedEvidenceReader)), (owned) => owned.dispose())
  startupTrace("runtime event store live made")
  const eventReader = await runtime.runPromise(EventReaderService)
  const eventStore = await runtime.runPromise(EventStoreService)
  startupTrace("runtime event reader ready")
  const eventWriter = await runtime.runPromise(EventStoreWriterService)
  startupTrace("runtime event writer ready")
  scope.own("event-store-writer-lane", await runtime.runPromise(EventStoreWriterLaneService), (lane) =>
    loggedOperation({ log, operation: "flush durable state", fields: { projectRoot: directories.projectRoot } }, async () => {
      const result = await lane.dispose()
      log.info("event-store writer lane drain done", { kind: result.kind, acked: result.acked.length })
      if (result.kind === "failed") throw new Error(`event-store writer lane drain failed: ${result.error.message}`)
    }))
  startupTrace("runtime writer lane ready")

  const projectionReader = eventReader
  // Corrects stored conversation damage once, in the background after startup (ARCH-SUBSTRATE-048).
  scope.own("history-correction-pass", startHistoryCorrectionPass({ dbFile: workspaceState.dbFile, store: projectionReader, writer: eventWriter }),
    (pass) => { pass.stop(); return pass.done })
  // The pass writes through the writer lane, so it settles in the first phase,
  // before the lane drains; the pass resumes from its watermark on the next open.
  scope.shutdown("history-correction-pass", "stop-runners")
  const manager = createSessionManager({
    projectRoot: directories.projectRoot,
    stateDir: directories.stateDir,
    executionCwd: directories.executionCwd,
    projectionReader,
    writer: eventWriter,
  })
  return assembleRuntimeChatKernel(directories, scope, backgroundLane, {
    runtime, eventReader, projectionReader, eventStore, eventWriter, manager, sessionOwnerPid: process.pid,
    stateReleaseResources: ["event-store-runtime", "workspace-state-generation"], served: false,
  })
}

/** Builds the runner pool and client projections over an explicitly owned state authority. */
export async function assembleRuntimeChatKernel(
  { projectRoot, stateDir, userDataRoot }: Pick<ProjectDirectories, "projectRoot" | "stateDir" | "userDataRoot">,
  scope: RuntimeOwnership,
  backgroundLane: RuntimeBackgroundLane,
  state: Pick<RuntimeChatKernel, "runtime" | "eventReader" | "projectionReader" | "eventStore" | "eventWriter" | "manager" | "sessionOwnerPid" | "stateReleaseResources"> & {
    /** An account service serves this runtime, so its next start continues the work that an exit cuts. */
    readonly served: boolean
  },
): Promise<RuntimeChatKernel> {
  const { runtime, eventReader, projectionReader, eventStore, eventWriter, manager } = state
  const sessionStore = scope.own(
    "session-store",
    createSessionStore(runtime, projectionReader),
    (store) => store.disposeAll(),
  )
  const workflowHosts = scope.own("workflow-hosts", workflowRunOwner().hosts({
    runtime, projectionReader, writer: eventWriter, attachChildProjection: childSessionProjectionAttachment(sessionStore), served: state.served,
  }), (hosts) => hosts.disposeAll("runtime"))
  const keeper = createCommandKeeper({ reader: eventReader, writer: eventWriter, manager })
  const bus = scope.own("runtime-ui-bus", createRuntimeUiBus(), (owned) => owned.clear())
  const transcriptCache = scope.own(
    "transcript-cache",
    createTranscriptProjectionCache({ sessionStore, reader: eventReader, projectionReader, projectRoot }),
    (owned) => owned.dispose(),
  )
  const projections = await createFrontendProjections(scope, {
    sessionStore,
    manager,
    directories: { projectRoot, stateDir, userDataRoot },
    eventReader,
    projectionReader,
    onStored: eventStore.onStored,
    bus,
    transcriptCache,
    backgroundLane,
    keeper,
    // A chat that no runner holds shows a seed of its log, which a kept
    // command's settlement passes. A runner's own turn keeps its display.
    refreshDisplay: (sessionId) => refreshOpenChatDisplay({ sessionStore, manager, projectionReader, transcriptCache, directories: { projectRoot, stateDir } }, sessionId, { keep: "turnInFlight" }),
  })
  startupTrace("runtime session store created")
  startupTrace("runtime session manager created")
  return { ...state, sessionStore, workflowHosts, keeper, bus, transcriptCache, projections }
}
