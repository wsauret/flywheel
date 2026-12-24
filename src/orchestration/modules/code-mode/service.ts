import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { createSessionFairAdmission } from "../../../infra/process/session-fair-admission.js"
import type { ModuleServiceInstance } from "../../app-service/executor/execution/module-service-host.js"
import type { ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"
import { callScript, type CodeModeInvocation } from "./invocation/script-call.js"
import type { ScriptHost } from "./invocation/script-run.js"
import { CODE_MODE_LIMITS, type CodeModeLimits } from "./limits.js"
import { CODE_MODE_WORKER_POOL, createInvocationWorkerPool, spawnInvocationWorker, type InvocationWorker, type WorkerPoolSettings } from "./invocation/worker-pool.js"

/** Four Workers bound the measured memory cost of parallel scripts while
 *  keeping the executor responsive. The allowance is this service's alone:
 *  shell work never consumes it. */
const CODE_MODE_CAPACITY = 4

/** The executor's Code Mode capacity: a session-fair admission of four
 *  running scripts, in their calls or in the background, over a pool of at
 *  most four reusable Workers, which starts with the first script. Excess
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
  const live = new Set<Promise<unknown>>()
  const workers = createInvocationWorkerPool(options.openWorker ?? spawnInvocationWorker, { ...CODE_MODE_WORKER_POOL, ...options.pool })
  const admission = createSessionFairAdmission(CODE_MODE_CAPACITY)
  const host: ScriptHost = {
    limits: { ...CODE_MODE_LIMITS, ...options.limits }, workers, closed: closed.signal,
    // A script holds its slot until its last cleanup, also after its call returned, so the slots are what disposal waits for.
    admission: {
      ...admission,
      async acquire(sessionId, signal) {
        const release = await admission.acquire(sessionId, signal)
        const ended = Promise.withResolvers<void>()
        live.add(ended.promise)
        return () => {
          live.delete(ended.promise)
          ended.resolve()
          release()
        }
      },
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
