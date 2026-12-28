import { createBoundedWorkerSpawner } from "../../../infra/process/workers/bounded-worker-spawner.js"
import { DebugLog, parseForwardedLogRecord } from "../../../infra/diagnostics/debug-log.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { ProjectId } from "../../../infra/projects/project-records.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createBackgroundLane } from "../../../infra/diagnostics/operation-log.js"
import { serveOwnedProcessBridge, type OwnedProcessBridge } from "../../../infra/owned-process-bridge.js"
import type { GuardianControl } from "../../../infra/process-supervisor.js"
import { terminateWorker } from "../../../infra/process/workers/worker-termination.js"
import type { StoreUsage } from "../../session/persistence/storage/event-store-maintenance.js"
import type { StoreReclaimResult } from "../../workspace-state/store-reclaim.js"
import type { LeaveRequest } from "../place/leave-project.js"
import type { PlaceFacts } from "../place/project-data-work.js"
import { decodeProjectRefusal, type ProjectRefusal } from "../../../protocol/runtime/project-acts.js"
import { decodeServeStartRefusal, ServeStartupFailure, type ServeStartRefusal } from "../../../protocol/runtime/serve-handshake.js"
import type { MeasureRequest, ProjectMeasure } from "./project-measure.js"
import type { IdleSearchBounds, RuntimeMaintenanceWorkerFrame, RuntimeMaintenanceWorkerInit } from "./runtime-maintenance-worker.js"

const log = Log.create({ service: "runtime-maintenance-owner" })

/** One project's maintenance job, as the project's composition knows it:
 *  its startup upkeep, or one idle reclaim run. */
interface ProjectMaintenanceJob {
  readonly kind: "startup" | "idle-reclaim"
  /** Names the project in the job's records. */
  readonly projectId: ProjectId
  readonly directories: StartupDirectories
  /** Serves the project's state channel on `port` for the job's Worker, from
   *  the project's one writer. The returned close stops serving and joins the
   *  requests in flight. */
  readonly serveState: (port: MessagePort) => () => Promise<void>
  /** Told the store's usage once the job's work is done, and by idle
   *  reclaim also as its superseded plan is read and deleted. */
  readonly onUsage?: (usage: StoreUsage) => void
  /** Told that the job did all its work, before it settles. A job that was
   *  withdrawn or failed settles without it. */
  readonly onFinished?: () => void
  /** How far idle reclaim's searches looked in the project's last runs, and
   *  the listener told each search's new bound as the run reaches it. */
  readonly searchedThrough?: IdleSearchBounds
  readonly onSearched?: (search: string, through: number) => void
}

/** The handle a project composition holds on its own job. */
interface ProjectMaintenance {
  /** Settles when the job has ended or was withdrawn, whatever it did. */
  readonly settled: Promise<void>
  /** Queues the job once the project's foreground is ready (ARCH-RUNTIME-044). Later
   *  calls, and a call after the withdrawal, do nothing. */
  admit(): void
  /** Withdraws the job and settles when nothing of it remains: a queued job
   *  never starts, and a running one is cut and joined with every process it
   *  launched. It never waits for another project's job. */
  withdraw(): Promise<void>
}

export interface MaintenanceQueue {
  project(job: ProjectMaintenanceJob): ProjectMaintenance
  /** Runs the Reclaim storage command's erase, prune, and rebuild of a project
   *  the account has closed, in the queue's turn, and answers its result. */
  reclaim(directories: StartupDirectories): Promise<StoreReclaimResult>
  /** Moves or joins a project's data in a Worker of its own (`settleProjectData`),
   *  at once: an open waits for it, and no job of another project may delay it.
   *  Rejects with the words of the failure. */
  settlePlace(facts: PlaceFacts): Promise<void>
  /** Ends a project (`leaveProject`) in a Worker of its own, at once, and answers why not. */
  leave(request: LeaveRequest): Promise<ProjectRefusal | undefined>
  /** Finishes the ends that an earlier service did not finish, or only those
   *  that the open of `project` waits for (`finishLeftProjects`), in a Worker of
   *  its own, at once. Rejects with the words and the refusal of the failure. */
  finishLeft(userDataRoot: string, project?: { readonly id: ProjectId; readonly root: string }): Promise<void>
  /** Reads the numbers of the Projects view in a Worker of its own, until all
   *  are told or `signal` aborts. Never rejects. */
  measure(requests: readonly MeasureRequest[], measured: (measure: ProjectMeasure) => void, signal: AbortSignal): Promise<void>
  /** Admits no job from now on and joins the job that runs. Each project
   *  withdraws its own job when it closes, so the account disposes this after
   *  its projects. */
  dispose(): Promise<void>
}

export interface MaintenanceQueueOptions {
  readonly workerUrl: string
  readonly guardian: Pick<GuardianControl, "openGeneration">
}

/** The account's startup maintenance: one job for each project open, run one
 *  at a time, each in its own one-shot Worker, so at most one maintenance
 *  Worker is live in the account service and none stays idle between jobs. */
export function createMaintenanceQueue(options: MaintenanceQueueOptions): MaintenanceQueue {
  const lane = createBackgroundLane(log, "runtime-maintenance")
  let closed = false
  // The jobs that wait for no other one, each in a Worker of its own.
  const own = new Set<Promise<void>>()
  const stopping = new AbortController()
  const runOwn = async (job: WorkerJob, signal = new AbortController().signal): Promise<void> => {
    if (closed) throw new Error("The account service is stopping.")
    const running = runMaintenanceWorkerJob(options, job, signal)
    own.add(running)
    await running.finally(() => { own.delete(running) })
  }
  /** Runs a job that the open of a project waits for. `lost` says that its Worker ended without an answer. */
  const runForOpen = async (job: PlaceJob, lost: string): Promise<void> => {
    let failure: PlaceFailure | undefined = { error: lost }
    await runOwn({ ...job, onPlaced: (answer) => { failure = answer } })
    if (failure !== undefined) throw new ServeStartupFailure(failure.error, failure.refusal)
  }
  return {
    project(job) {
      const withdrawal = new AbortController()
      const done = Promise.withResolvers<void>()
      let admitted = false
      let running = false
      const { projectId } = job
      return {
        settled: done.promise,
        admit() {
          if (admitted || closed || withdrawal.signal.aborted) return
          admitted = true
          DebugLog.record({ type: "runtime.maintenance.queued", payload: { projectId, kind: job.kind } })
          lane.runInBackground("job", async () => {
            if (withdrawal.signal.aborted) return
            running = true
            try {
              await runMaintenanceWorkerJob(options, job, withdrawal.signal)
            } finally {
              running = false
              done.resolve()
            }
          })
        },
        withdraw() {
          if (!withdrawal.signal.aborted) {
            withdrawal.abort()
            // `running` tells a job cut short from one that never started.
            if (admitted) DebugLog.record({ type: "runtime.maintenance.withdrawn", payload: { projectId, running } })
          }
          if (!running) done.resolve()
          return done.promise
        },
      }
    },
    reclaim(directories) {
      if (closed) return Promise.resolve({ outcome: { kind: "failed", message: "The account service is stopping." } })
      const ended = Promise.withResolvers<StoreReclaimResult>()
      lane.runInBackground("reclaim", async () => {
        let answered: StoreReclaimResult = { outcome: { kind: "failed", message: "The reclaim job ended without an outcome." } }
        try {
          await runMaintenanceWorkerJob(options, { kind: "reclaim", directories, onReclaimed: (result) => { answered = result } }, new AbortController().signal)
        } finally {
          ended.resolve(answered)
        }
      })
      return ended.promise
    },
    settlePlace: (facts) => runForOpen({ kind: "place", facts }, "The move of the project's data ended without an answer. Open the project again."),
    async leave(request) {
      let refusal: ProjectRefusal | undefined = { kind: "failed", message: "Flywheel stopped before it finished. It continues when it starts again." }
      await runOwn({ kind: "leave", request, onLeft: (answer) => { refusal = answer.refusal } })
      return refusal
    },
    finishLeft: (userDataRoot, project) => runForOpen({ kind: "finish-left", userDataRoot, ...(project === undefined ? {} : { project }) }, "The end of an earlier project in this folder did not finish. Open the project again."),
    async measure(requests, measured, signal) {
      if (closed || signal.aborted || requests.length === 0) return
      const until = AbortSignal.any([signal, stopping.signal])
      await runOwn({ kind: "measure", requests, onMeasured: (measure) => { if (!until.aborted) measured(measure) } }, until)
    },
    async dispose() {
      closed = true
      stopping.abort()
      await Promise.allSettled([lane.settled(), ...own])
    },
  }
}

/** A job that the open of a project waits for. */
type PlaceJob = {
  readonly kind: "place"
  readonly facts: PlaceFacts
} | {
  readonly kind: "finish-left"
  readonly userDataRoot: string
  readonly project?: { readonly id: ProjectId; readonly root: string }
}

interface PlaceFailure {
  readonly error: string
  readonly refusal?: ServeStartRefusal
}

type WorkerJob = ProjectMaintenanceJob | (PlaceJob & {
  readonly onPlaced: (failure: PlaceFailure | undefined) => void
}) | {
  readonly kind: "reclaim"
  readonly directories: StartupDirectories
  readonly onReclaimed: (result: StoreReclaimResult) => void
} | {
  readonly kind: "leave"
  readonly request: LeaveRequest
  readonly onLeft: (answer: { readonly refusal?: ProjectRefusal }) => void
} | {
  readonly kind: "measure"
  readonly requests: readonly MeasureRequest[]
  readonly onMeasured: (measure: ProjectMeasure) => void
}

/** What the Worker of a job without a state channel is told to do. */
function ownJobInit(job: Exclude<WorkerJob, ProjectMaintenanceJob>) {
  switch (job.kind) {
    case "reclaim": return { job: job.kind, directories: job.directories } as const
    case "place": return { job: job.kind, facts: job.facts } as const
    case "leave": return { job: job.kind, request: job.request } as const
    case "finish-left": return { job: job.kind, userDataRoot: job.userDataRoot, ...(job.project === undefined ? {} : { project: job.project }) } as const
    case "measure": return { job: job.kind, requests: job.requests } as const
  }
}

/** Starts one Worker for one job and joins it. The Worker, its bridge, the
 *  guardian generation behind the bridge, and the state channel are all
 *  released before this settles, whatever the job did. Never rejects: a job
 *  that fails is logged and holds nothing. */
async function runMaintenanceWorkerJob(options: MaintenanceQueueOptions, job: WorkerJob, signal: AbortSignal): Promise<void> {
  // The `runtime-maintenance` budget of one generation applies per job: each
  // job takes a spawner of its own and never starts a second Worker.
  const spawn = createBoundedWorkerSpawner("runtime-maintenance")
  let worker: Worker
  try {
    worker = spawn(options.workerUrl, { name: "flywheel-maintenance", ref: false, smol: true })
  } catch (error) {
    log.warn("startup maintenance Worker unavailable", { error: errorMessage(error), errorDetail: errorDetail(error) })
    return
  }
  DebugLog.record({ type: "runtime.worker.allocated", payload: { kind: "maintenance" } })
  const closed = new Promise<void>((resolve) => { worker.addEventListener("close", () => { resolve() }, { once: true }) })
  worker.addEventListener("message", (event) => {
    const record = workerLogRecord(event.data)
    if (record) DebugLog.record(record)
    const frame = workerResultFrame(event.data)
    if (frame?.flywheel === "maintenance.usage" && "projectId" in job) job.onUsage?.(frame.usage)
    if (frame?.flywheel === "maintenance.finished" && "projectId" in job) job.onFinished?.()
    if (frame?.flywheel === "maintenance.reclaimed" && job.kind === "reclaim") job.onReclaimed(frame.result)
    if (frame?.flywheel === "maintenance.placed" && "onPlaced" in job) job.onPlaced(frame.error === undefined ? undefined : { ...frame, error: frame.error })
    if (frame?.flywheel === "maintenance.left" && job.kind === "leave") job.onLeft(frame)
    if (frame?.flywheel === "maintenance.measured" && job.kind === "measure") job.onMeasured(frame.measure)
    if (frame?.flywheel === "maintenance.searched" && "projectId" in job) job.onSearched?.(frame.search, frame.through)
  })
  // A Worker that fails outside its own crash handler, such as in its import,
  // is ended here, so the join below never waits for a thread that is stuck.
  worker.addEventListener("error", (event) => {
    log.warn("startup maintenance Worker failed", { error: event.message || "it reported no cause" })
    void terminateWorker(worker)
  })
  let bridge: OwnedProcessBridge | undefined
  let stopServingState: (() => Promise<void>) | undefined
  const cut = (): void => { void bridge?.close() }
  void closed.then(() => { bridge?.peerExited() })
  signal.addEventListener("abort", cut, { once: true })
  try {
    // The guardian side of the job's generation is served here, and the
    // Worker receives the other end once, so no relay stands between them.
    // The state channel is served the same way, from the project's writer.
    const ownership = new MessageChannel()
    bridge = serveOwnedProcessBridge({ port: ownership.port1, guardian: options.guardian })
    if (!("projectId" in job)) {
      const init: RuntimeMaintenanceWorkerInit = { flywheel: "maintenance.init", ...ownJobInit(job), ownership: ownership.port2 }
      worker.postMessage(init, [ownership.port2])
    } else {
      const state = new MessageChannel()
      stopServingState = job.serveState(state.port1)
      const init: RuntimeMaintenanceWorkerInit = {
        flywheel: "maintenance.init", job: job.kind, projectId: job.projectId, directories: job.directories, ownership: ownership.port2, state: state.port2,
        ...(job.searchedThrough === undefined ? {} : { searchedThrough: job.searchedThrough }),
      }
      worker.postMessage(init, [ownership.port2, state.port2])
    }
    log.debug("maintenance job started", { ...("directories" in job ? { projectRoot: job.directories.projectRoot } : "facts" in job ? { projectRoot: job.facts.projectRoot } : {}), kind: job.kind })
    // The Worker ends itself once its job and its settlement are done; a
    // withdrawal ends its generation, which cuts the job short.
    await closed
  } catch (error) {
    log.warn("startup maintenance could not start", { error: errorMessage(error), errorDetail: errorDetail(error) })
    await terminateWorker(worker)
  } finally {
    signal.removeEventListener("abort", cut)
    const closure = await bridge?.close()
    if (closure && !closure.settled) log.warn("a maintenance job's commands did not prove settlement", { reason: closure.reason })
    await stopServingState?.()
    await closed
  }
}

/** A usage, search-bound, finish, or reclaim frame of the Worker, read structurally: the Worker is
 *  the same build, so its frames carry the shapes its init names. */
function workerResultFrame(data: unknown): Extract<RuntimeMaintenanceWorkerFrame, { flywheel: "maintenance.usage" | "maintenance.finished" | "maintenance.reclaimed" | "maintenance.searched" | "maintenance.placed" | "maintenance.left" | "maintenance.measured" }> | undefined {
  if (typeof data !== "object" || data === null || !("flywheel" in data)) return undefined
  if (data.flywheel === "maintenance.finished") return { flywheel: "maintenance.finished" }
  if (data.flywheel === "maintenance.placed") {
    const refusal = "refusal" in data ? decodeServeStartRefusal(data.refusal) : undefined
    return { flywheel: "maintenance.placed", ...("error" in data && typeof data.error === "string" ? { error: data.error } : {}), ...(refusal === undefined ? {} : { refusal }) }
  }
  if (data.flywheel === "maintenance.left") {
    const refusal = "refusal" in data ? decodeProjectRefusal(data.refusal) : undefined
    return { flywheel: "maintenance.left", ...(refusal === undefined ? {} : { refusal }) }
  }
  if (data.flywheel === "maintenance.measured" && "measure" in data && isProjectMeasure(data.measure)) return { flywheel: "maintenance.measured", measure: data.measure }
  if (data.flywheel === "maintenance.searched" && "search" in data && typeof data.search === "string" && "through" in data && typeof data.through === "number") {
    return { flywheel: "maintenance.searched", search: data.search, through: data.through }
  }
  if (data.flywheel === "maintenance.usage" && "usage" in data && isStoreUsage(data.usage)) return { flywheel: "maintenance.usage", usage: data.usage }
  if (data.flywheel === "maintenance.reclaimed" && "result" in data && isReclaimResult(data.result)) return { flywheel: "maintenance.reclaimed", result: data.result }
  return undefined
}

function isProjectMeasure(value: unknown): value is ProjectMeasure {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
    && (!("chats" in value) || typeof value.chats === "number") && (!("bytes" in value) || typeof value.bytes === "number")
}

function isStoreUsage(value: unknown): value is StoreUsage {
  return typeof value === "object" && value !== null && "storeBytes" in value && typeof value.storeBytes === "number"
    && "reclaimableBytes" in value && typeof value.reclaimableBytes === "number"
    && "supersededBytes" in value && typeof value.supersededBytes === "number"
    && "liveBytes" in value && typeof value.liveBytes === "number"
    && "incremental" in value && typeof value.incremental === "boolean"
}

function isReclaimResult(value: unknown): value is StoreReclaimResult {
  if (typeof value !== "object" || value === null || !("outcome" in value)) return false
  const { outcome } = value
  return typeof outcome === "object" && outcome !== null && "kind" in outcome && (outcome.kind === "reclaimed" || outcome.kind === "refused" || outcome.kind === "failed")
}

function workerLogRecord(data: unknown) {
  if (typeof data !== "object" || data === null || !("flywheel" in data) || data.flywheel !== "maintenance.log" || !("record" in data)) return undefined
  return parseForwardedLogRecord(data.record)
}
