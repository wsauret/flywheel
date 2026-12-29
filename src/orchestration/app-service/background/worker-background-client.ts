import { Cause, Context, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect"
import { RpcClient, RpcClientError, RpcGroup } from "effect/rpc"
import { isAbortError } from "../../../infra/timing/abort.js"
import { createBoundedWorkerSpawner, WorkerGenerationBudgetExhausted } from "../../../infra/process/workers/bounded-worker-spawner.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { DebugLog, type LogHome } from "../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { ProjectFolders } from "../../../infra/platform/files/directory-authorities.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { bunWorkerClientLayers } from "../../../infra/process/workers/bun-worker-rpc.js"
import type { RuntimeSessionDetailQuery, RuntimeSessionDetailResult } from "../../../protocol/session/session-detail-protocol-types.js"
import { type DiscoveredProject, type ProjectDiscoveryRequest, RuntimeBackgroundRpc, type RuntimeBackgroundSummaryResult } from "../../../protocol/rpc/runtime-protocol-schemas.js"
import { stringRequestId } from "../../../protocol/rpc/rpc-request-id.js"
import { protocolBackgroundQueryResultSchema, protocolBackgroundSchema, type ProtocolBackgroundDomain, type ProtocolBackgroundQuery, type ProtocolBackgroundQueryResult, type ProtocolBackgroundSnapshot } from "../../../protocol/modules.js"
import type { TotalsWanted } from "../../session/metadata/catalog/summary-index/session-summary-index.js"
import type { RuntimeBackgroundWorkerInit } from "./runtime-background-worker.js"
import type { RecallInput, RecallResult } from "../../../protocol/transcript/conversation-recall.js"
import type { ClosedChatsAnswer, ClosedChatsRequest } from "../../../protocol/rpc/closed-chats-schemas.js"
import type { ChatSearchRequest, ChatSearchResult, TranscriptSearchRequest, TranscriptSearchResult } from "../../../protocol/transcript/transcript-protocol-types.js"

type RuntimeBackgroundProtocolClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof RuntimeBackgroundRpc>,
  RpcClientError.RpcClientError
>

class RuntimeBackgroundProtocolClientService extends Context.Service<
  RuntimeBackgroundProtocolClientService,
  RuntimeBackgroundProtocolClient
>()("flywheel/RuntimeBackgroundProtocolClient") {}

export interface RuntimeBackgroundClient {
  warm(): Promise<void>
  snapshot(): Promise<RuntimeBackgroundSummaryResult>
  sessionSummaryImmediate(sessionIds: readonly string[]): Promise<RuntimeBackgroundSummaryResult>
  waitForTotals(sessionIds: readonly string[], wanted: TotalsWanted): Promise<RuntimeBackgroundSummaryResult>
  sessionDetail(query: RuntimeSessionDetailQuery): Promise<RuntimeSessionDetailResult>
  moduleSnapshot<Domain extends ProtocolBackgroundDomain>(domain: Domain, sessionId: string): Promise<ProtocolBackgroundSnapshot<Domain>>
  moduleQuery<Query extends ProtocolBackgroundQuery>(query: Query): Promise<ProtocolBackgroundQueryResult<Query["type"]>>
  recall(conversationId: string, contract: RecallInput): Promise<RecallResult>
  transcriptSearch(request: TranscriptSearchRequest): Promise<TranscriptSearchResult>
  /** `signal` withdraws the search: the Worker stops it at its next stage. */
  findChats(request: ChatSearchRequest, signal?: AbortSignal): Promise<ChatSearchResult>
  close(): Promise<void>
}

const log = Log.create({ service: "runtime-background-client" })

/** The listed chats of projects that this process does not have open, read
 *  from their own stores (ARCH-RUNTIME-092). It opens and holds no project. */
export interface ClosedProjectsClient {
  /** What is new of each project since what its request holds. A project with
   *  nothing new is absent. */
  read(requests: readonly ClosedChatsRequest[]): Promise<readonly ClosedChatsAnswer[]>
  /** Stops a read of the project and frees what the Worker holds of it. */
  release(projectRoot: string): Promise<void>
}

export interface WorkerBackgroundProcessClient {
  /** Lists project choices without opening a project. Rejects on a failed registry read or disposal. */
  discover(request: ProjectDiscoveryRequest): Promise<readonly DiscoveredProject[]>
  readonly closedProjects: ClosedProjectsClient
  acquire(project: ProjectFolders): RuntimeBackgroundClient
  /** Runs one pass of the breadcrumb sweep of the data folder `stateDir` on the Worker thread and resolves when it is done.
   *  Rejects with the pass's failure, or as an abort when this client's disposal withdrew the pass. */
  sweepBreadcrumbs(stateDir: ProjectStateDir): Promise<void>
  /** Loads the native libraries of the search and image tools on the Worker thread, so that the first load on the
   *  calling process's own loop does not wait for the operating system to validate their files. Rejects when the
   *  Worker did not run it, or as an abort when this client's disposal withdrew it. */
  prepareToolLibraries(): Promise<void>
  dispose(): Promise<void>
}

interface ProcessBackgroundClientOptions {
  readonly workerUrl: string
  readonly logHome: LogHome
  /** Whether this process owns the rebuild of a project's session summary
   *  index: the account's history does, and an executor does not
   *  (ARCH-SUBSTRATE-053). */
  readonly rebuildsSummaries: boolean
  /** Whether the Worker counts the rows of stored history that its reads
   *  return: only the account's history does (ARCH-SUBSTRATE-058). */
  readonly countsReads?: boolean
}

/** Owns one bounded Worker allocator for its process and lends project-bound
 * readers. Zero open projects does not reset its generation budget. An executor
 * also runs two jobs on the Worker that would block its event loop: the
 * breadcrumb sweep and the first load of its tool libraries. */
export function createProcessBackgroundClient(options: ProcessBackgroundClientOptions): WorkerBackgroundProcessClient {
  let workerBudgetExhaustionReported = false
  let workerAllocated = false
  const allocateWorker = createBoundedWorkerSpawner("runtime-background")
  const spawn = (): Worker => {
    try {
      const worker = allocateWorker(options.workerUrl, { name: "flywheel-runtime-background", ref: false })
      workerAllocated = true
      DebugLog.record({ type: "runtime.worker.allocated", payload: { kind: "background" } })
      return worker
    } catch (error) {
      const exhausted = error instanceof WorkerGenerationBudgetExhausted
      if (!exhausted || !workerBudgetExhaustionReported) {
        workerBudgetExhaustionReported ||= exhausted
        log.warn(exhausted ? "runtime background Worker budget exhausted" : "runtime background Worker failed to start", {
          error: errorMessage(error),
          errorDetail: errorDetail(error),
        })
      }
      throw error
    }
  }
  const initializeWorker = (worker: Worker): void => {
    // Bun Workers do not observe process.env mutations made after process boot,
    // so the owner passes the level captured when it allocates the Worker. The
    // Worker always receives a level, so only this process warns about a value
    // that names none.
    const init: RuntimeBackgroundWorkerInit = {
      flywheel: "background.init",
      logHome: options.logHome,
      logLevel: Log.envLevel() ?? "INFO",
      rebuildsSummaries: options.rebuildsSummaries,
      countsReads: options.countsReads,
    }
    worker.postMessage(init, [])
  }
  const runtime = ManagedRuntime.make(
    Layer.effect(RuntimeBackgroundProtocolClientService, RpcClient.make(RuntimeBackgroundRpc, { generateRequestId: stringRequestId })).pipe(
      Layer.provide(RpcClient.layerProtocolWorker({ size: 1, concurrency: 8 })),
      Layer.provide(bunWorkerClientLayers(spawn, initializeWorker)),
    ),
  )
  /** The open clients of each data folder. Two open projects can have one path. */
  const references = new Map<ProjectStateDir, number>()
  const releases = createOrderedLane()
  let disposed = false
  let disposal: Promise<void> | undefined

  /** Disposing the runtime interrupts every call it still carries, and an
   *  aborted `signal` interrupts its own call. An interruption is a withdrawn
   *  read, not a failed read, so it rejects as an abort that each caller classifies through
   *  `isAbortError`. Every other failure rejects as `runPromise` would. */
  async function call<A, E>(run: (client: RuntimeBackgroundProtocolClient) => Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
    // An aborted signal interrupts the call, and the RPC client sends the Worker the interrupt.
    const exit = await runtime.runPromiseExit(Effect.flatMap(RuntimeBackgroundProtocolClientService, run), signal ? { signal } : undefined)
    if (Exit.isSuccess(exit)) return exit.value
    if (Cause.hasInterruptsOnly(exit.cause)) throw new DOMException("Runtime background call interrupted", "AbortError")
    throw Cause.squash(exit.cause)
  }

  /** A job that holds no project reader. A job that arrives after disposal is
   *  withdrawn, as a job that disposal interrupts is. */
  const job = <A, E>(run: (client: RuntimeBackgroundProtocolClient) => Effect.Effect<A, E>): Promise<A> =>
    disposed ? Promise.reject(new DOMException("Runtime background process client is disposed", "AbortError")) : call(run)

  return {
    sweepBreadcrumbs: (stateDir) => job((client) => client.RuntimeBackgroundSweepBreadcrumbs({ stateDir })),
    prepareToolLibraries: () => job((client) => client.RuntimeBackgroundPrepareToolLibraries()),
    discover: (request) => job((client) => client.RuntimeBackgroundDiscoverProjects(request)),
    closedProjects: {
      read: (projects) => call((client) => client.RuntimeBackgroundClosedChats({ projects })),
      release: (projectRoot) => call((client) => client.RuntimeBackgroundReleaseClosedChats({ projectRoot })),
    },
    acquire({ projectRoot, stateDir }) {
      if (disposed) throw new Error("Runtime background process client is disposed")
      references.set(stateDir, (references.get(stateDir) ?? 0) + 1)
      // Every read names both folders, because a Worker that replaces a crashed
      // one opens the project again at the next read.
      const folders = { projectRoot, stateDir }
      let closed = false
      // Closing this client releases its project in the Worker, which cancels
      // the reads still running there and refuses the ones that arrive after.
      // Whatever a call meets once its client closed is that close, not a
      // failed read, so it rejects as an abort, as a call the client refuses
      // itself does. A client that is still open reports every failure as it is.
      const projectCall = async <A, E>(run: (client: RuntimeBackgroundProtocolClient) => Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> => {
        if (closed) throw new DOMException("Runtime background client is closed", "AbortError")
        try {
          return await call(run, signal)
        } catch (error) {
          if (closed && !isAbortError(error)) throw new DOMException(`Runtime background client closed during the call: ${errorMessage(error)}`, "AbortError")
          throw error
        }
      }
      return {
        warm: () => projectCall(() => Effect.void),
        snapshot: () => projectCall((client) => client.RuntimeBackgroundSnapshot(folders)),
        sessionSummaryImmediate: (sessionIds) => projectCall((client) => client.RuntimeBackgroundSessionSummaryImmediate({ ...folders, sessionIds })),
        waitForTotals: (sessionIds, wanted) => projectCall((client) => client.RuntimeBackgroundWaitForTotals({ ...folders, sessionIds, wanted })),
        sessionDetail: ({ sessionId }) => projectCall((client) => client.RuntimeBackgroundSessionDetail({ ...folders, sessionId })),
        moduleSnapshot: (domain, sessionId) => projectCall((client) => client.RuntimeBackgroundModuleSnapshot({ ...folders, domain, sessionId }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(protocolBackgroundSchema(domain))))),
        moduleQuery: <Query extends ProtocolBackgroundQuery>(query: Query) => projectCall((client) => client.RuntimeBackgroundModuleQuery({ ...folders, query }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(protocolBackgroundQueryResultSchema<Query["type"]>(query.type))))),
        recall: (conversationId, contract) => projectCall((client) => client.RuntimeBackgroundRecall({ ...folders, conversationId, contract })),
        transcriptSearch: (request) => projectCall((client) => client.RuntimeBackgroundTranscriptSearch({ ...folders, request })),
        findChats: (request, signal) => projectCall((client) => client.RuntimeBackgroundChatSearch({ ...folders, request }), signal),
        close() {
          if (closed) return releases.settled()
          closed = true
          return releases.run(async () => {
            const remaining = (references.get(stateDir) ?? 1) - 1
            if (remaining > 0) {
              references.set(stateDir, remaining)
              return
            }
            references.delete(stateDir)
            try {
              await call((client) => client.RuntimeBackgroundReleaseProject({ stateDir }))
            } catch (err) {
              log.warn("runtime background project release failed", { projectRoot, error: errorMessage(err), errorDetail: errorDetail(err) })
            }
          })
        },
      }
    },
    dispose() {
      disposed = true
      disposal ??= releases.settled().then(async () => {
        if (references.size !== 0) {
          throw new Error(`Runtime background process client still has ${references.size} project reference(s)`)
        }
        if (workerAllocated) {
          try {
            await call((client) => client.RuntimeBackgroundShutdown())
          } catch (err) {
            log.warn("runtime background Worker shutdown failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
          }
        }
        try {
          await runtime.dispose()
        } catch (err) {
          log.warn("runtime background Worker dispose failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
        }
      })
      return disposal
    },
  }
}
