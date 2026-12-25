import { Cause, Effect, Exit } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { SessionFairAdmission } from "../../../../infra/process/session-fair-admission.js"
import type { ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import type { CreateNestedToolDispatchBatch, ToolContext, ToolResult, ToolStateBatch } from "../../../agent-runtime/tools/types.js"
import type { RunningScript } from "../../../agent-runtime/tools/bash/execution/running-work-check.js"
import type { CodeModeToolSet } from "../descriptors.js"
import type { CodeModeLimits } from "../limits.js"
import { codeModeSections } from "../result-format.js"
import type { ExecuteCall } from "../script/script-calls.js"
import type { HostMessage, VariablesRecord } from "./invocation-protocol.js"
import { createLogMirror } from "./log-mirror.js"
import { resultText, type Ended, type Ending } from "./result-text.js"
import { createBridge } from "./script-bridge.js"
import type { SuspendedShare } from "./suspended-bytes.js"
import type { InvocationWorker, InvocationWorkerPool, RetireReason } from "./worker-pool.js"

const log = Log.create({ service: "code-mode" })

/** What every script of one executor shares. */
export interface ScriptHost {
  readonly limits: CodeModeLimits
  readonly workers: InvocationWorkerPool
  /** The slots of scripts that hold a Worker. */
  readonly admission: SessionFairAdmission
  /** Gives one script its share of the bytes for suspended states. */
  readonly suspendedShare: () => SuspendedShare
  /** Aborts when the executor stops serving scripts, which ends every script. */
  readonly closed: AbortSignal
  /** Hears of each script, so that disposal can wait for its last cleanup. */
  readonly track: (done: Promise<unknown>) => void
}

/** One script with everything of its launch that it keeps for as long as it runs. */
export interface ScriptLaunch {
  readonly program: Extract<HostMessage, { type: "start" }>["program"]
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
  /** The time that the script held Workers, and the nested calls that it made. */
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

/** What happens to the Worker of a script that ended there this way. Only a
 *  program that returned on its own leaves a guest that a reset can clear. */
function verdictOf(ended: Ended): "reuse" | RetireReason {
  if (ended.kind === "result") return ended.ending === "returned" ? "reuse" : ended.ending
  return ended.kind
}

/** The failure of a script that held its Worker for the whole limit. */
const workerTimeMessage = (activeMs: number, bash: boolean): string =>
  `Execution timed out after ${activeMs}ms of running time. ${bash ? "Move heavy computation to a shell command." : "Split the work into shorter scripts."}`

function logVariables({ restoreMs, saveMs, names, characters, lost, dropped }: VariablesRecord, toolUseId: string): void {
  log.debug("script variables saved", { toolUseId, restoreMs, saveMs, names, characters })
  if (lost > 0) log.info("script variables reset, because this script engine cannot read them", { toolUseId, names: lost })
  for (const { reason, ...loss } of dropped) log.info("script variables dropped", { toolUseId, reason, ...loss })
}

/** Starts one script and owns it until its result: its admission slot and Worker lease, both given up while it only waits
 *  on its nested calls (ARCH-TOOLS-081), its suspended state, its nested batch, its abort signal, its clock, its call
 *  list, and its output. The signal is the script's own, so the end of the turn that launched it ends it only while a
 *  call still waits for it (ARCH-TOOLS-080). */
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
    finished.resolve({ ended: how, running: batch?.unsettled() ?? [], outliving: batch?.outliving() ?? [], calls: calls.map((call) => ({ ...call })) })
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
  const forWorker = (): Promise<void> | undefined => waitedUntilMs === undefined ? waited.promise : undefined
  /** The time on the Workers before the current one. */
  let activeMs = 0
  const bash = context.capabilities?.("bash") === true
  const endForWorkerTime = (): void => end({ kind: "timeout", message: workerTimeMessage(limits.activeMs, bash) })
  const share = host.suspendedShare()
  const takeSlot = () => host.admission.acquire(context.sessionId ?? context.artifactScopeId, over.signal)

  /** Runs the script on one Worker until it ends or is suspended, and gives the state of a suspended script. The lease
   *  returns the Worker, which the pool resets for the next script only when nothing of this one still runs there and
   *  otherwise terminates, so guest work stops. The slot is free only after that, so the pool never holds more Workers
   *  than the admission has slots. */
  const runOnWorker = (bridge: ReturnType<typeof createBridge>, snapshot: ToolStateSnapshot, state: Uint8Array<ArrayBuffer> | undefined, releaseSlot: () => void) => Effect.scoped(Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(releaseSlot))
    // Retirement is the default: only a program that returned on its own or was
    // suspended whole, with no interruption, hands its Worker back.
    let verdict: "reuse" | RetireReason = "failed"
    const leased = yield* Effect.exit(Effect.acquireRelease(
      Effect.try({ try: host.workers.lease, catch: (cause) => cause }),
      (lease, exit) => Effect.promise(() => lease.release(Exit.isSuccess(exit) ? verdict : Exit.hasInterrupts(exit) ? "interrupted" : "failed")),
    ))
    if (Exit.isFailure(leased)) {
      end({ kind: "failed", message: `Code runtime could not start: ${errorMessage(Cause.squash(leased.cause))}` })
      return undefined
    }
    const { worker } = leased.value
    const bytes = state?.byteLength
    const startedAt = performance.now()
    const onStarted = bytes === undefined ? started.resolve : () => log.debug("script resumed", { toolUseId: parentToolUseId, bytes, ms: performance.now() - startedAt })
    const attached = yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(worker, onStarted)),
      ({ detach }) => Effect.sync(detach),
    )
    const { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs, suspendAfterMs } = limits
    const { revision, descriptors, namespaces } = launch.tools
    const held = revision !== undefined && heldRevisions.get(worker) === revision
    const start: HostMessage = {
      type: "start",
      program: state === undefined ? launch.program : { state },
      cwd: context.executionCwd,
      toolCalls: bridge.countedCalls(),
      ...(snapshot.length ? { snapshot } : {}),
      ...(revision === undefined ? {} : { revision }),
      ...(held ? {} : { descriptors, namespaces }),
      limits: { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs, suspendAfterMs },
      bash,
      ...(launch.confirmStart || state !== undefined ? { confirmStart: true } : {}),
    }
    // A descriptor schema that cannot be cloned fails this invocation only.
    const posted = yield* Effect.exit(Effect.try({ try: () => worker.postMessage(start, { transfer: state === undefined ? [] : [state.buffer] }), catch: (cause) => cause }))
    if (Exit.isFailure(posted)) end({ kind: "failed", message: `Code runtime could not start: ${errorMessage(Cause.squash(posted.cause))}` })
    // A guest that fails to prepare the runtime crashes, and the pool retires its Worker.
    else {
      share.hold(0)
      if (revision !== undefined && !held) heldRevisions.set(worker, revision)
      attached.open()
    }
    // The host's limit on Worker time runs once the program is handed over, so
    // the time in the queue and the time that the script is suspended never
    // count, and a Worker that never starts is still bounded (ARCH-TOOLS-082).
    workerSince = performance.now()
    endWait()
    const clock = setTimeout(endForWorkerTime, limits.activeMs - activeMs)
    const left = yield* Effect.promise(() => Promise.race([finished.promise, attached.suspended]))
    clearTimeout(clock)
    activeMs += performance.now() - workerSince
    workerSince = undefined
    if ("ended" in left) {
      verdict = verdictOf(left.ended)
      return undefined
    }
    verdict = "reuse"
    log.debug("script suspended", { toolUseId: parentToolUseId, bytes: left.state.byteLength, ms: left.ms })
    return left.state
  }))

  // The scope acquires the log mirror and the nested batch and releases them in
  // reverse on every exit: the batch aborts and joins every nested call and
  // publishes missing terminals, and the logs flush once. The batch has this
  // one close owner, so no exit path can settle before its join.
  const program = (state: ToolStateBatch | undefined, firstSlot: () => void) => Effect.scoped(Effect.gen(function* () {
    const snapshot = state?.values() ?? []
    yield* Effect.addFinalizer(() => Effect.sync(() => logs.close()))
    const opened = yield* Effect.acquireRelease(Effect.sync(() => launch.createBatch({
      tools: launch.tools.callable,
      functions: launch.tools.functions,
      parentToolUseId,
      ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
      signal: over.signal,
      onNestedStart: logs.publish,
    })), (acquired) => acquired.close())
    batch = opened
    yield* Effect.addFinalizer(() => Effect.sync(() => share.hold(0)))
    const bridge = createBridge({ batch: opened, functions: launch.tools.functions, logs, limits, share, calls, over: over.signal, end, scriptId: parentToolUseId })
    let suspended = yield* runOnWorker(bridge, snapshot, undefined, firstSlot)
    while (suspended !== undefined) {
      // A busy host can take a suspension a little after the limit passed.
      if (activeMs >= limits.activeMs) endForWorkerTime()
      // A suspended script that ends takes no Worker again, also when it ends as its slot comes free.
      const slot = yield* Effect.promise(() => awaitWithAbortSignal(bridge.untaken(), over.signal).then(takeSlot).catch(() => undefined))
      if (over.signal.aborted) slot?.()
      if (slot === undefined || over.signal.aborted) break
      suspended = yield* runOnWorker(bridge, snapshot, suspended, slot)
    }
    const finish = yield* Effect.promise(() => finished.promise)
    const { ended: how } = finish
    const returned = how.kind === "result" && how.ending === "returned" ? how : undefined
    const outcome = how.kind === "result" ? how.outcome : how.kind === "interrupted" ? "interrupted" : "error"
    const saves = returned !== undefined && !background
    const sections = {
      ...codeModeSections(how.kind === "result" ? how.sections : { failure: how.message }, logs.snapshot()),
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

  // Plain try/finally: no interruption can land between admission and the
  // release of the slot, which a script that never reaches a Worker needs. The
  // script reads its own abort and answers with a result that names the nested
  // calls it leaves running (ARCH-TOOLS-050).
  const execute = async (): Promise<ToolResult> => {
    const { timeoutMs } = launch
    const deadline = timeoutMs === undefined ? undefined : setTimeout(() => end({ kind: "timeout", message: `Execution timed out after ${timeoutMs}ms.` }), timeoutMs)
    try {
      const release = await takeSlot()
      try {
        const state = context.openToolState && await awaitWithAbortSignal(context.openToolState(), over.signal)
        over.signal.throwIfAborted()
        return await Effect.runPromise(program(state, release))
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

  const done = execute()
  host.track(done)
  return {
    startedAtMs,
    started: started.promise,
    done,
    stop,
    moveToBackground() {
      if (ended !== undefined) return false
      background = true
      return true
    },
    usage: () => ({ activeMs: Math.round(activeMs + (workerSince === undefined ? 0 : performance.now() - workerSince)), calls: calls.length }),
    progress: {
      workerWait: {
        heldMs: (untilMs = Date.now()) => Math.max(0, Math.min(waitedUntilMs ?? untilMs, untilMs) - startedAtMs),
        hold: forWorker,
        wait: forWorker,
      },
      latestOutput: logs.latest,
    },
  }
}
