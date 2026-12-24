import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { createSessionFairAdmission } from "../../../infra/process/session-fair-admission.js"
import type { ModuleServiceInstance } from "../../app-service/executor/execution/module-service-host.js"
import type { ContinuedWork, DispatchedToolContext, SavedWork, ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"
import type { CodeModeToolSet } from "./descriptors.js"
import { callScript, type CodeModeInvocation } from "./invocation/script-call.js"
import { continueScript } from "./invocation/script-continue.js"
import type { ScriptHost, ScriptRun } from "./invocation/script-run.js"
import { createSuspendedBytes } from "./invocation/suspended-bytes.js"
import { HOST_CLOCK, startStopDeadline, type StopClock, type StopDeadline } from "./invocation/stop-deadline.js"
import { CODE_MODE_LIMITS, type CodeModeLimits } from "./limits.js"
import { CODE_MODE_WORKER_POOL, createInvocationWorkerPool, spawnInvocationWorker, type InvocationWorker, type WorkerPoolSettings } from "./invocation/worker-pool.js"

/** Four Workers bound the measured memory cost of parallel scripts while
 *  keeping the executor responsive. The allowance is this service's alone:
 *  shell work never consumes it. */
const CODE_MODE_CAPACITY = 4

/** The executor's Code Mode capacity: a session-fair admission of four
 *  scripts that hold a Worker, in their calls or in the background, over a pool
 *  of at most four reusable Workers, which starts with the first script. A
 *  script that only waits on its calls holds neither (ARCH-TOOLS-081). Excess
 *  scripts wait, and an abort while waiting removes the script before any
 *  batch or Worker lease exists. */
export interface CodeModeService extends ModuleServiceInstance {
  run(invocation: CodeModeInvocation, context: ToolContext): Promise<ToolResult>
  /** Continues a script that an earlier build saved, with those of `tools` that it could call at its launch. */
  continue(work: SavedWork, context: DispatchedToolContext, tools: CodeModeToolSet): Promise<ContinuedWork | { readonly refused: string } | undefined>
}

export const codeModeService = moduleServiceHandle<CodeModeService>("code-mode")

export interface CodeModeServiceOptions {
  /** Opens a Worker when the pool has no idle one; a real Bun Worker by default. */
  readonly openWorker?: () => InvocationWorker
  readonly limits?: Partial<CodeModeLimits>
  readonly pool?: Partial<WorkerPoolSettings>
  /** Measures the deadline of a planned stop. */
  readonly clock?: StopClock
}

export function createCodeModeService(options: CodeModeServiceOptions = {}): CodeModeService {
  const closed = new AbortController()
  const live = new Map<ScriptRun, Promise<void>>()
  /** Set once the runtime stops. */
  let refusing = false
  /** The deadline of a planned replacement, which also stops the running scripts. */
  let stop: StopDeadline | undefined
  const workers = createInvocationWorkerPool(options.openWorker ?? spawnInvocationWorker, { ...CODE_MODE_WORKER_POOL, ...options.pool })
  const limits = { ...CODE_MODE_LIMITS, ...options.limits }
  const host: ScriptHost = {
    limits, workers, closed: closed.signal,
    refusing: () => refusing,
    admission: createSessionFairAdmission(CODE_MODE_CAPACITY),
    suspendedShare: createSuspendedBytes(limits.maxTotalSuspendedBytes),
    track(run) {
      const settled = run.done.then(() => {}, () => {})
      live.set(run, settled)
      void settled.then(() => live.delete(run))
      // A script that was on its way when the stop began.
      if (stop) void run.stopForReplacement(stop)
    },
  }

  return {
    run: (invocation, context) => callScript(invocation, context, host),
    continue: (work, context, tools) => continueScript(work, context, tools, host),
    // The sessions end their scripts, or save them for the next build, so the stop only refuses new ones here.
    closeAdmission() { refusing = true },
    async stopForReplacement() {
      refusing = true
      stop ??= startStopDeadline(limits.stopGraceMs, options.clock ?? HOST_CLOCK)
      const deadline = stop
      await Promise.all([...live.keys()].map((run) => run.stopForReplacement(deadline)))
    },
    async dispose() {
      // Shutdown already ended every running tool and every session's
      // background work; disposal waits for each script's own cleanup
      // instead of cutting it short, and then terminates the Workers that
      // the pool still holds.
      refusing = true
      closed.abort(new Error("Code Mode is shutting down"))
      await Promise.all(live.values())
      await workers.close()
    },
  }
}
