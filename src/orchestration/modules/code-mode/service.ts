import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { createSessionFairAdmission } from "../../../infra/process/session-fair-admission.js"
import type { ModuleServiceInstance } from "../../app-service/executor/execution/module-service-host.js"
import type { ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"
import { callScript, type CodeModeInvocation } from "./invocation/script-call.js"
import type { ScriptHost } from "./invocation/script-run.js"
import { createSuspendedBytes } from "./invocation/suspended-bytes.js"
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
}

export const codeModeService = moduleServiceHandle<CodeModeService>("code-mode")

export interface CodeModeServiceOptions {
  /** Opens a Worker when the pool has no idle one; a real Bun Worker by default. */
  readonly openWorker?: () => InvocationWorker
  readonly limits?: Partial<CodeModeLimits>
  readonly pool?: Partial<WorkerPoolSettings>
}

export function createCodeModeService(options: CodeModeServiceOptions = {}): CodeModeService {
  const closed = new AbortController()
  const live = new Set<Promise<void>>()
  const workers = createInvocationWorkerPool(options.openWorker ?? spawnInvocationWorker, { ...CODE_MODE_WORKER_POOL, ...options.pool })
  const limits = { ...CODE_MODE_LIMITS, ...options.limits }
  const host: ScriptHost = {
    limits, workers, closed: closed.signal,
    admission: createSessionFairAdmission(CODE_MODE_CAPACITY),
    suspendedShare: createSuspendedBytes(limits.maxTotalSuspendedBytes),
    track(done) {
      const settled = done.then(() => {}, () => {})
      live.add(settled)
      void settled.then(() => live.delete(settled))
    },
  }
  const closeAdmission = (): void => {
    if (!closed.signal.aborted) closed.abort(new Error("Code Mode is shutting down"))
  }

  return {
    run: (invocation, context) => callScript(invocation, context, host),
    closeAdmission,
    async dispose() {
      // Shutdown already ended every running tool and every session's
      // background work; disposal waits for each script's own cleanup
      // instead of cutting it short, and then terminates the Workers that
      // the pool still holds.
      closeAdmission()
      await Promise.all(live)
      await workers.close()
    },
  }
}
