import { Cause, Effect, Exit } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { SessionFairAdmission } from "../../../../infra/process/session-fair-admission.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import type { CreateNestedToolDispatchBatch, ToolContext, ToolResult, ToolStateBatch } from "../../../agent-runtime/tools/types.js"
import type { RunningScript } from "../../../agent-runtime/tools/bash/execution/running-work-check.js"
import type { CodeModeToolSet } from "../descriptors.js"
import type { CodeModeLimits } from "../limits.js"
import { codeModeSections, sectionsText, type CodeModeSections } from "../result-format.js"
import type { ExecuteCall } from "../script/script-calls.js"
import type { HostMessage, VariablesRecord } from "./invocation-protocol.js"
import { createLogMirror, type LogMirror } from "./log-mirror.js"
import { resultText, type Ended, type Ending } from "./result-text.js"
import { attachBridge } from "./script-bridge.js"
import type { InvocationWorker, InvocationWorkerPool, RetireReason } from "./worker-pool.js"

const log = Log.create({ service: "code-mode" })

/** What every script of one executor shares. */
export interface ScriptHost {
  readonly limits: CodeModeLimits
  readonly workers: InvocationWorkerPool
  /** The slots of scripts that hold a Worker. */
  readonly admission: SessionFairAdmission
  /** Aborts when the executor stops serving scripts, which ends every script. */
  readonly closed: AbortSignal
}

/** One script with everything of its launch that it keeps for as long as it runs. */
export interface ScriptLaunch {
  readonly code: string
  /** The hard deadline from the launch, which includes every wait of the script (ARCH-TOOLS-082). */
  readonly timeoutMs: number | undefined
  readonly outputTokens: number
  readonly tools: CodeModeToolSet
  readonly parentToolUseId: string
  readonly createBatch: CreateNestedToolDispatchBatch
  readonly context: ToolContext
  /** Asks the guest to confirm that the program passed its checks and starts (`ScriptRun.started`). */
  readonly confirmStart: boolean
  /** Shows the script's whole live output so far. */
  readonly emitOutput: (text: string) => void
}

/** One script from its launch to its result, whoever waits for it. */
export interface ScriptRun {
  readonly startedAtMs: number
  /** Settles when the program starts, for a launch that asked. It never settles for a script that ends before that. */
  readonly started: Promise<void>
  /** The result, after every nested call settled. It rejects when a fact of a nested call could not be stored. */
  readonly done: Promise<ToolResult>
  /** Ends the script; `message` is what its result says about it. */
  stop(message: string): void
  /** Marks that no call waits for the script any more, so it saves nothing. False when the script already ended or was
   *  stopped: its result then belongs to its call. */
  moveToBackground(): boolean
  /** The time that the script held a Worker, and the nested calls that it made. */
  usage(): { readonly activeMs: number; readonly calls: number }
  readonly progress: RunningScript
}

/** The revision whose prepared runtime each live Worker's guest holds: the
 *  revision of the last start that carried its descriptors. A start at that
 *  revision sends no descriptors, so the executor clones none and the guest
 *  rebuilds neither its `tools` trie nor its search index. A Worker that the
 *  pool retires leaves this map with its last reference. */
const heldRevisions = new WeakMap<InvocationWorker, string>()

const NOT_SAVED = "The variables and store() changes of this script were not saved"

/** What happens to the Worker of an invocation that ended this way. Only a
 *  program that returned on its own leaves a guest that a reset can clear. */
function verdictOf(ended: Ended): "reuse" | RetireReason {
  if (ended.kind === "result") return ended.ending === "returned" ? "reuse" : ended.ending
  return ended.kind
}

/** The failure of a script that held its Worker for the whole limit. */
const workerTimeMessage = (activeMs: number, bash: boolean): string =>
  `Execution timed out after ${activeMs}ms of running time. ${bash ? "Run a long command with the shell tool in the background, not in a script." : "Split the work into shorter scripts."}`

/** The sections of an ending that the host reports itself: the program's output and logs as the host retained them,
 *  and the failure. */
function failure(kind: "ExecutionFailure" | "TimeoutExceeded", message: string, logs: LogMirror): CodeModeSections {
  return codeModeSections({ ok: false, error: { kind, message }, ...logs.snapshot() })
}

function logVariables({ restoreMs, saveMs, names, characters, lost, dropped }: VariablesRecord, toolUseId: string): void {
  log.debug("script variables saved", { toolUseId, restoreMs, saveMs, names, characters })
  if (lost > 0) log.info("script variables reset, because this script engine cannot read them", { toolUseId, names: lost })
  for (const { reason, ...loss } of dropped) log.info("script variables dropped", { toolUseId, reason, ...loss })
}

/** Starts one script and owns it until its result: its admission slot, its Worker lease, its nested batch, its abort
 *  signal, its clock, its call list, and its output. The signal is the script's own, so the end of the turn that
 *  launched it ends it only while a call still waits for it (ARCH-TOOLS-080). */
export function startScript(launch: ScriptLaunch, host: ScriptHost): ScriptRun {
  const { context, parentToolUseId } = launch
  const { limits } = host
  const startedAtMs = Date.now()
  const calls: ExecuteCall[] = []
  let batch: NestedToolDispatchBatch | undefined
  let ended: Ended | undefined
  const finished = Promise.withResolvers<Ending>()
  /** Aborts the waits and the nested calls of the script once it ended. */
  const over = new AbortController()
  // The first ending wins. It records the calls still running before the abort that ends them can settle them.
  const end = (how: Ended): void => {
    if (ended !== undefined) return
    ended = how
    finished.resolve({ ended: how, running: batch?.unsettled() ?? [], calls: calls.map((call) => ({ ...call })) })
    endWait()
    over.abort(new Error(how.kind === "result" ? "The script ended." : how.message))
  }
  const stop = (message: string): void => end({ kind: "interrupted", message })
  const onHostClosed = (): void => stop(errorMessage(host.closed.reason))
  if (host.closed.aborted) onHostClosed()
  else host.closed.addEventListener("abort", onHostClosed, { once: true })

  const started = Promise.withResolvers<void>()
  const logs = createLogMirror(launch.emitOutput, limits)
  let background = false
  let workerSince: number | undefined
  /** When the script had a Worker, or ended without one. */
  let waitedUntilMs: number | undefined
  const waited = Promise.withResolvers<void>()
  const endWait = (): void => {
    waitedUntilMs ??= Date.now()
    waited.resolve()
  }
  let activeMs = 0

  // The scope acquires the log mirror, the nested batch, the lease, and the
  // bridge in that order and releases them in reverse on every exit: the
  // bridge detaches; the lease returns the Worker, which the pool resets for
  // the next script only when the program returned on its own and otherwise
  // terminates, so guest work stops; the batch aborts and joins every nested
  // call and publishes missing terminals; and the logs flush once. The batch
  // has this one close owner, so no exit path can settle before its join.
  const program = (state: ToolStateBatch | undefined) => Effect.scoped(Effect.gen(function* () {
    const snapshot = state?.values() ?? []
    yield* Effect.addFinalizer(() => Effect.sync(() => logs.close()))
    const opened = yield* Effect.acquireRelease(Effect.sync(() => launch.createBatch({
      tools: launch.tools.callable,
      parentToolUseId,
      ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
      signal: over.signal,
      onNestedStart: logs.publish,
    })), (acquired) => acquired.close())
    batch = opened
    // Retirement is the default: only an invocation that ends with a program
    // that returned on its own, and no interruption, hands its Worker back.
    let verdict: "reuse" | RetireReason = "failed"
    const leased = yield* Effect.exit(Effect.acquireRelease(
      Effect.try({ try: host.workers.lease, catch: (cause) => cause }),
      (lease, exit) => Effect.promise(() => lease.release(Exit.isSuccess(exit) ? verdict : Exit.hasInterrupts(exit) ? "interrupted" : "failed")),
    ))
    if (Exit.isFailure(leased)) {
      const message = `Code runtime could not start: ${errorMessage(Cause.squash(leased.cause))}`
      end({ kind: "failed", message })
      return { outcome: "error", content: sectionsText(failure("ExecutionFailure", message, logs)) } satisfies ToolResult
    }
    const { worker } = leased.value
    const bridge = yield* Effect.acquireRelease(
      Effect.sync(() => attachBridge({ worker, batch: opened, logs, limits, calls, end, onStarted: started.resolve })),
      (attached) => Effect.sync(() => attached.detach()),
    )
    const { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs } = limits
    const { revision, descriptors } = launch.tools
    const bash = context.capabilities?.("bash") === true
    const held = revision !== undefined && heldRevisions.get(worker) === revision
    const start: HostMessage = {
      type: "start",
      source: launch.code,
      ...(snapshot.length ? { snapshot } : {}),
      ...(revision === undefined ? {} : { revision }),
      ...(held ? {} : { descriptors }),
      limits: { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs },
      bash,
      ...(launch.confirmStart ? { confirmStart: true } : {}),
    }
    // A descriptor schema that cannot be cloned fails this invocation only.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    const posted = yield* Effect.exit(Effect.try({ try: () => worker.postMessage(start), catch: (cause) => cause }))
    if (Exit.isFailure(posted)) end({ kind: "failed", message: `Code runtime could not start: ${errorMessage(Cause.squash(posted.cause))}` })
    // A guest that fails to prepare the runtime crashes, and the pool retires its Worker.
    else if (revision !== undefined && !held) heldRevisions.set(worker, revision)
    // The host's limit on Worker time starts once the program is handed over,
    // so the time in the queue never counts and a Worker that never starts is
    // still bounded (ARCH-TOOLS-082).
    workerSince = performance.now()
    endWait()
    const clock = setTimeout(() => end({ kind: "timeout", message: workerTimeMessage(limits.activeMs, bash) }), limits.activeMs)
    const finish = yield* Effect.promise(() => finished.promise)
    clearTimeout(clock)
    activeMs = performance.now() - workerSince
    workerSince = undefined
    const { ended: how } = finish
    verdict = verdictOf(how)
    const returned = how.kind === "result" && how.ending === "returned" ? how : undefined
    const outcome = how.kind === "result" ? how.outcome : how.kind === "interrupted" ? "interrupted" : "error"
    const saves = returned !== undefined && !background
    // A program that the heap watchdog stopped, or whose runtime crashed, has
    // no result of its own, so its output and logs are what the host retained.
    const sections = {
      ...returned?.sections ?? (how.kind === "result"
        ? failure("ExecutionFailure", how.sections.failure ?? "", logs)
        : failure(how.kind === "timeout" ? "TimeoutExceeded" : "ExecutionFailure", how.message, logs)),
      ...(state && !saves ? { notes: background ? `${NOT_SAVED}, because it ended in the background.` : `${NOT_SAVED}.` } : {}),
    }
    const { text, ...recovery } = resultText(sections, finish, outcome, { outputTokens: launch.outputTokens, diagnosticTokens: limits.maxDiagnosticTokens })
    const images = bridge.images()
    const writes = saves ? returned.writes : undefined
    if (saves && returned.variables) logVariables(returned.variables, parentToolUseId)
    return {
      outcome,
      ...(images.length === 0 ? { content: text } : {
        content: [{ type: "text", text }, ...images.map(({ image }) => image)],
        imageCalls: images.map(({ toolUseId }) => toolUseId),
      }),
      ...(state && writes ? { reserveToolState: () => state.reserve(writes), toolStateOutlivesError: true } : {}),
      ...recovery,
    } satisfies ToolResult
  }))

  // Plain try/finally: the slot is released only after every scope finalizer
  // settled, including a failed terminal publication, and no interruption can
  // land between admission and this release. The script reads its own abort
  // and answers with a result that names the nested calls it leaves running
  // (ARCH-TOOLS-050).
  const execute = async (): Promise<ToolResult> => {
    const { timeoutMs } = launch
    const deadline = timeoutMs === undefined ? undefined : setTimeout(() => end({ kind: "timeout", message: `Execution timed out after ${timeoutMs}ms.` }), timeoutMs)
    try {
      const release = await host.admission.acquire(context.sessionId ?? context.artifactScopeId, over.signal)
      try {
        const state = context.openToolState && await awaitWithAbortSignal(context.openToolState(), over.signal)
        over.signal.throwIfAborted()
        return await Effect.runPromise(program(state))
      } finally {
        release()
      }
    } catch (error) {
      // The script ended during its wait for a Worker or for the tool state. An interrupted call rejects, as any tool
      // call that its turn cuts, but the notice of a background script states the end.
      if (ended !== undefined && ended.kind !== "result" && error === over.signal.reason && (ended.kind === "timeout" || background)) {
        return { outcome: ended.kind === "interrupted" ? "interrupted" : "error", content: `${ended.message}\n\nThe script did not start.` }
      }
      throw error
    } finally {
      clearTimeout(deadline)
      host.closed.removeEventListener("abort", onHostClosed)
    }
  }

  return {
    startedAtMs,
    started: started.promise,
    done: execute(),
    stop,
    moveToBackground() {
      if (ended !== undefined) return false
      background = true
      return true
    },
    usage: () => ({ activeMs: Math.round(workerSince === undefined ? activeMs : performance.now() - workerSince), calls: calls.length }),
    progress: {
      workerWait: {
        heldMs: (untilMs = Date.now()) => Math.max(0, Math.min(waitedUntilMs ?? untilMs, untilMs) - startedAtMs),
        hold: () => waitedUntilMs === undefined ? true : undefined,
        released: () => waited.promise,
      },
      latestOutput: logs.latest,
    },
  }
}
