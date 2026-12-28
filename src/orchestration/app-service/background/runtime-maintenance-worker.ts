import type { DebugLogRecordInput } from "../../../infra/diagnostics/debug-log.js"
import type { StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { ProjectId } from "../../../infra/projects/project-records.js"
import { runModuleMaintenance } from "../../module-contract/module-catalog.js"
import { installCrashPolicy, recordFatal } from "../../../infra/process/crash-policy.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { createMessagePortProcessEndpoint } from "../../../infra/process/channels/internal-process-channel.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { connectOwnedProcessBridge } from "../../../infra/owned-process-bridge.js"
import { resolveEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import type { LauncherScope } from "../../../infra/process-supervisor.js"
import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { INCREMENTAL_VACUUM_STEP_PAGES, pruneSupersededFactsThrough, readEventStoreSizeStats, readStoreUsage, type StoreUsage } from "../../session/persistence/storage/event-store-maintenance.js"
import { eraseDeletedSessions } from "../../session/persistence/storage/deleted-session-erase.js"
import { sweepStagedContent } from "../../session/persistence/storage/staged-content-sweep.js"
import { SHARED_PROMPT_TEXT_PASS_ID, SHARED_PROMPT_TEXT_STEP, sharePromptText } from "../../workspace-state/migrations/shared-prompt-text.js"
import { reclaimStoreExclusively, type StoreReclaimResult } from "../../workspace-state/store-reclaim.js"
import { sweepIdleScratch } from "../../session/persistence/storage/session-artifacts.js"
import { mutationGitDirectoryName, mutationGitRuntimeExists } from "../../agent-runtime/tools/bash/git/bash-git-wrapper.js"
import type { WorkerSelf } from "../../../infra/process/workers/bun-worker-rpc.js"
import { finishLeftProjects, leaveProject, type LeaveRequest } from "../place/leave-project.js"
import { type PlaceFacts, settleProjectData } from "../place/project-data-work.js"
import type { ProjectRefusal } from "../../../protocol/runtime/project-acts.js"
import { type ServeStartRefusal, startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"
import { type MeasureRequest, measureProjects, type ProjectMeasure } from "./project-measure.js"
import { createProjectExecutionState } from "../project-state/project-execution-state.js"
import type { ProjectStateClient } from "../project-state/project-state-client.js"
import { connectProjectStateChannel } from "../project-state/project-state-channel.js"
import { runHistoryCorrectionScan } from "../../session/conversation/tree/conversation-history-correction-pass.js"

/* The jobs one maintenance Worker runs:
 *  - `startup`: the upkeep a project's open defers until its foreground is ready.
 *  - `idle-reclaim`: the erase of deleted chats, the superseded prune, the
 *    sweep of staged content, the move of inline prompt text to the shared
 *    text store, and the incremental vacuum while the project runs no work, in
 *    bounded steps that stop when work starts.
 *  - `reclaim`: the Reclaim storage command's erase, prune, and rebuild,
 *    on a project the account has closed, so it has no state channel.
 *  - `place`: the move or the join of a project's data, which an open waits
 *    for, before anything has the project open.
 *  - `leave`: the end of a project that a person asked for, on projects that
 *    the account has closed.
 *  - `finish-left`: the ends that an earlier service did not finish, or only
 *    those that the open of a project waits for.
 *  - `measure`: the numbers of the Projects view, while a view is open. */

/** How far each search of idle reclaim looked in the project's last runs, by
 *  the fact type of a superseded prune or by the id of a fact pass. */
export interface IdleSearchBounds { readonly [search: string]: number }

export type RuntimeMaintenanceWorkerInit = {
  readonly flywheel: "maintenance.init"
  /** The Worker's end of its guardian generation. */
  readonly ownership: MessagePort
} & (
  | {
    readonly directories: StartupDirectories
    readonly job: "startup" | "idle-reclaim"
    readonly projectId: string
    /** The Worker's end of the project's state channel, which the account
     *  serves from the project's one writer. */
    readonly state: MessagePort
    readonly searchedThrough?: IdleSearchBounds
  }
  | { readonly job: "reclaim"; readonly directories: StartupDirectories }
  | { readonly job: "place"; readonly facts: PlaceFacts }
  | { readonly job: "leave"; readonly request: LeaveRequest }
  | { readonly job: "finish-left"; readonly userDataRoot: string; readonly project?: { readonly id: ProjectId; readonly root: string } }
  | { readonly job: "measure"; readonly requests: readonly MeasureRequest[] }
)

/** The frames the maintenance Worker posts to its owner: its log records,
 *  the store usage a project job measured last, that a project job did all its
 *  work, the reclaim's result, and in `maintenance.placed` what the open of a
 *  project waits for, with the failure of that open when there is one. */
export type RuntimeMaintenanceWorkerFrame =
  | { readonly flywheel: "maintenance.log"; readonly record: DebugLogRecordInput }
  | { readonly flywheel: "maintenance.usage"; readonly usage: StoreUsage }
  | { readonly flywheel: "maintenance.finished" }
  | { readonly flywheel: "maintenance.reclaimed"; readonly result: StoreReclaimResult }
  | { readonly flywheel: "maintenance.placed"; readonly error?: string; readonly refusal?: ServeStartRefusal }
  | { readonly flywheel: "maintenance.left"; readonly refusal?: ProjectRefusal }
  | { readonly flywheel: "maintenance.measured"; readonly measure: ProjectMeasure }
  | { readonly flywheel: "maintenance.searched"; readonly search: string; readonly through: number }

const log = Log.create({ service: "runtime-maintenance" })

/** Runs one project's startup maintenance job and exits (ARCH-RUNTIME-044). It reads
 *  the store on its own read-only connection and writes only through the
 *  project's state channel, so the state Worker stays the store's one writer
 *  while this Worker's synchronous reads stay off every other loop. */
export async function runRuntimeMaintenanceWorker(worker: WorkerSelf, init: RuntimeMaintenanceWorkerInit): Promise<void> {
  // The job opens no log file: its records join the account service's one
  // stream, and a file per job would be a file per project open.
  await Log.init({ forward: (record) => { worker.postMessage({ flywheel: "maintenance.log", record } satisfies RuntimeMaintenanceWorkerFrame, []) } })
  installCrashPolicy({
    role: "runtime-maintenance-worker", log,
    fatal: (failure, kind) => {
      recordFatal(log, kind, failure)
      return Log.closeGlobal().finally(() => process.exit(1))
    },
  })
  const post = (frame: RuntimeMaintenanceWorkerFrame): void => { worker.postMessage(frame, []) }
  const ownership = connectOwnedProcessBridge({ port: init.ownership })
  const state = !("state" in init) ? undefined : connectProjectStateChannel(createMessagePortProcessEndpoint({ port: init.state, decode: (value) => value }), { kind: "maintenance", projectId: init.projectId })
  await runRuntimeMaintenanceLifecycle({
    lifetime: ownership.lifetime,
    work: async (signal) => {
      if (init.job === "measure") return await measureProjects(init.requests, signal, (measure) => { post({ flywheel: "maintenance.measured", measure }) })
      if (init.job === "leave") {
        try {
          const refusal = await leaveProject(init.request, ownedCommandRunner(ownership.launcher))
          post({ flywheel: "maintenance.left", ...(refusal === undefined ? {} : { refusal }) })
        } catch (error) {
          // The person who asked reads these words, and the lifecycle records the error.
          post({ flywheel: "maintenance.left", refusal: { kind: "failed", message: errorMessage(error) } })
          throw error
        }
        return
      }
      if (init.job === "place" || init.job === "finish-left") {
        try {
          await (init.job === "place" ? settleProjectData(init.facts) : finishLeftProjects(init.userDataRoot, ownedCommandRunner(ownership.launcher), init.project))
          post({ flywheel: "maintenance.placed" })
        } catch (error) {
          // The open that waits fails with these words, and the lifecycle records the error.
          const refusal = startRefusalOf(error)
          post({ flywheel: "maintenance.placed", error: errorMessage(error), ...(refusal === undefined ? {} : { refusal }) })
          throw error
        }
        return
      }
      if (init.job === "reclaim") {
        try {
          post({ flywheel: "maintenance.reclaimed", result: await reclaimStoreExclusively(init.directories) })
        } catch (error) {
          // The person reads the message, and the lifecycle records the error.
          post({ flywheel: "maintenance.reclaimed", result: { outcome: { kind: "failed", message: errorMessage(error) } } })
          throw error
        }
        return
      }
      if (state === undefined) throw new Error("A project job has the project's state channel")
      const dbPath = resolveEventStoreDbFile(init.directories.stateDir)
      // A usage read is page headers and one index walk, so it never holds
      // the job past its work.
      const postUsage = (supersededBytes: number): void => {
        const usage = readStoreUsage(dbPath, supersededBytes)
        if (usage) post({ flywheel: "maintenance.usage", usage })
      }
      const steps: MaintenanceSteps = init.job === "idle-reclaim"
        ? (directories, _launcher, channel, _writer, cut) => runIdleReclaim(directories, channel, cut, init.searchedThrough ?? {}, {
          onSearched: (search, through) => { post({ flywheel: "maintenance.searched", search, through }) },
          onPending: postUsage,
        })
        : runStartupSteps
      await runMaintenanceWork(steps, init.directories, ownership.launcher, state, signal)
      // No superseded bytes are left to add: a finished idle run deleted every
      // row it planned, whose pages the read counts as free, and the startup
      // job plans none, because the idle run that follows it plans them from
      // the start of the store.
      postUsage(0)
      post({ flywheel: "maintenance.finished" })
    },
    closeLauncher: async () => {
      try {
        const closure = await ownership.launcher.close()
        if (!closure.settled) throw new Error(closure.reason)
      } finally {
        await state?.close()
      }
    },
    logOwnershipClosed: () => { log.debug("startup maintenance ownership closed") },
    closeLog: () => Log.closeGlobal(),
    exit: () => process.exit(0),
    reportFailure: (stage, error) => {
      log.warn("startup maintenance settlement failed", { stage, error: errorMessage(error), errorDetail: errorDetail(error) })
    },
  })
}

interface RuntimeMaintenanceLifecycleInput {
  /** Aborts when the job's owner ends its generation, which is how the owner
   *  withdraws the job (ARCH-RUNTIME-044). */
  readonly lifetime: AbortSignal
  readonly work: (signal: AbortSignal) => Promise<void>
  readonly closeLauncher: () => Promise<void>
  readonly logOwnershipClosed: () => void
  readonly closeLog: () => Promise<void>
  readonly exit: () => void
  readonly reportFailure: (stage: "work" | "launcher" | "log", error: unknown) => void
}

/** Owns cancellation and ordered settlement for one bounded maintenance Worker run. */
async function runRuntimeMaintenanceLifecycle(input: RuntimeMaintenanceLifecycleInput): Promise<void> {
  try {
    await input.work(input.lifetime)
  } catch (error) {
    // A withdrawn job stops where it is; that is its owner's decision, not a failure.
    if (!input.lifetime.aborted) input.reportFailure("work", error)
  } finally {
    let launcherClosed = false
    try {
      await input.closeLauncher()
      launcherClosed = true
    } catch (error) {
      input.reportFailure("launcher", error)
    }
    if (launcherClosed) input.logOwnershipClosed()
    try {
      await input.closeLog()
    } catch (error) {
      input.reportFailure("log", error)
    }
    input.exit()
  }
}

/** Runs ordered maintenance boundaries and checks cancellation before each one. */
async function runSerializedMaintenanceSteps(
  signal: AbortSignal,
  steps: readonly (() => void | Promise<void>)[],
): Promise<void> {
  for (const step of steps) {
    signal.throwIfAborted()
    await step()
  }
}

type MaintenanceSteps = (directories: StartupDirectories, launcher: LauncherScope, state: ProjectStateClient, writer: AsyncEventWriter, signal: AbortSignal) => Promise<void>

async function runMaintenanceWork(steps: MaintenanceSteps, directories: StartupDirectories, launcher: LauncherScope, state: ProjectStateClient, signal: AbortSignal): Promise<void> {
  const execution = await createProjectExecutionState(state)
  try {
    await steps(directories, launcher, state, execution.eventStore, signal)
  } finally {
    await execution.eventStoreRuntime.dispose()
  }
}

/** Gives space back while the project runs no work (ARCH-RUNTIME-083): the
 *  deleted chats first, then the superseded rows, then the staged content that
 *  nothing names, then the prompt text that facts still hold inline, then the
 *  free pages, each in bounded steps through the store's one writer. Each step
 *  is sent when the one before it finished, so the writer's queue never holds
 *  two: a write that arrives waits out one step at most, with no pause between
 *  steps. The owner withdraws the job when work starts, which stops it at the
 *  next step. One record when the run finishes: INFO when it gave something
 *  back, DEBUG for a run that found nothing. */
async function runIdleReclaim(
  directories: StartupDirectories,
  state: ProjectStateClient,
  signal: AbortSignal,
  searchedThrough: IdleSearchBounds,
  listeners: { readonly onSearched: (search: string, through: number) => void; readonly onPending: (supersededBytes: number) => void },
): Promise<void> {
  const started = performance.now()
  const dbPath = resolveEventStoreDbFile(directories.stateDir)
  const erased = await eraseDeletedSessions(directories, (sessionIds) => state.upkeep.eraseDeletedSessionsStep(sessionIds), signal)
  const pruned = await pruneSupersededFactsThrough(dbPath, (step) => state.upkeep.pruneSupersededStep(step.eventType, step.positions), { signal, plannedThrough: searchedThrough, onPlanned: listeners.onSearched, onPending: listeners.onPending })
  // It writes its own record, because it is one unit of work with its own evidence.
  await sweepStagedContent(dbPath, state.upkeep, signal)
  const examinedThrough = searchedThrough[SHARED_PROMPT_TEXT_PASS_ID]
  const shared = await sharePromptText(dbPath, state.upkeep.sharePromptText, {
    page: SHARED_PROMPT_TEXT_STEP, signal, onExamined: (through) => { listeners.onSearched(SHARED_PROMPT_TEXT_PASS_ID, through) }, ...(examinedThrough === undefined ? {} : { examinedThrough }),
  })
  const { pageSize } = readEventStoreSizeStats(dbPath)
  let pagesFreed = 0
  for (;;) {
    signal.throwIfAborted()
    const freed = await state.upkeep.incrementalVacuumStep(INCREMENTAL_VACUUM_STEP_PAGES)
    pagesFreed += freed
    // A step that frees less than it may has emptied the free list, and a
    // store not in incremental mode frees nothing at its first step.
    if (freed < INCREMENTAL_VACUUM_STEP_PAGES) break
  }
  const done = {
    ...erased,
    rowsDeleted: pruned.rowsDeleted,
    payloadBytesDeleted: pruned.payloadBytesDeleted,
    promptRowsShared: shared.rows,
    promptBytesShared: shared.bytesRemoved,
    bytesFreed: pagesFreed * pageSize,
    durationMs: Math.round(performance.now() - started),
  }
  if (done.rowsErased > 0 || done.rowsDeleted > 0 || done.promptRowsShared > 0 || done.bytesFreed > 0) log.info("idle store reclaim done", done)
  else log.debug("idle store reclaim done", done)
}

async function runStartupSteps(directories: StartupDirectories, launcher: LauncherScope, state: ProjectStateClient, writer: AsyncEventWriter, signal: AbortSignal): Promise<void> {
  // The state client is the reader, as in the executor, so a projection that
  // maintenance holds is keyed by the same object that releases it.
  const input = { directories, launcher, reader: state, writer, signal }
  const dbPath = resolveEventStoreDbFile(directories.stateDir)
  // A withdrawn job is not a failed step; the step runner ends the run.
  const contained = (failure: string, step: () => Promise<void>) => async (): Promise<void> => {
    try {
      await step()
    } catch (err) {
      if (signal.aborted) throw err
      log.warn(failure, { error: errorMessage(err), errorDetail: errorDetail(err) })
    }
  }
  await runSerializedMaintenanceSteps(signal, [
    contained("startup module maintenance failed", () => runModuleMaintenance(input)),
    // The scan's payload reads run on this Worker's own connection; the
    // state Worker, the store's one writer, corrects each candidate
    // (ARCH-SUBSTRATE-048).
    contained("conversation history correction pass failed", () => runHistoryCorrectionScan({
      dbFile: dbPath,
      correct: (candidate) => state.upkeep.correctHistory(candidate.conversationId, candidate.sessionId),
      writer,
      signal,
    })),
    // Last, because its walk can visit millions of files in a project whose
    // agents left clones behind, and nothing else waits on it.
    contained("idle scratch sweep failed", async () => {
      const startedAt = Date.now()
      const swept = await sweepIdleScratch({ stateDir: directories.stateDir, now: startedAt, signal, runGit: ownedCommandRunner(launcher), mutationGit: { current: mutationGitDirectoryName(process.execPath, process.platform), runtimeExists: mutationGitRuntimeExists } })
      log.info("idle scratch sweep done", { ...swept, durationMs: Date.now() - startedAt })
    }),
  ])
}
