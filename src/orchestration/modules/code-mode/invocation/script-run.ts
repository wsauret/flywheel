import { Cause, Effect, Exit } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { SessionFairAdmission } from "../../../../infra/process/session-fair-admission.js"
import type { ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import type { NestedToolDispatchBatch } from "../../../agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import type { CreateNestedToolDispatchBatch, ToolContext, ToolResult, ToolStateBatch } from "../../../agent-runtime/tools/types.js"
import type { RunningScript } from "../../../agent-runtime/tools/bash/execution/running-work-check.js"
import type { CrossingWork } from "../../../session/control/saved-work.js"
import type { CodeModeToolSet } from "../descriptors.js"
import type { CodeModeLimits } from "../limits.js"
import { codeModeSections } from "../result-format.js"
import type { ExecuteCall } from "../script/script-calls.js"
import type { HostMessage, VariablesRecord } from "./invocation-protocol.js"
import { createLogMirror } from "./log-mirror.js"
import { resultText, type Ended, type Ending } from "./result-text.js"
import { createBridge } from "./script-bridge.js"
import { createScriptSave, type Left, type SavedScript } from "./script-save.js"
import type { StopDeadline } from "./stop-deadline.js"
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
  /** Whether the runtime stops, so no new script starts. */
  readonly refusing: () => boolean
  /** Aborts when the executor stops serving scripts, which ends every script. */
  readonly closed: AbortSignal
  /** Hears of each script, so that disposal can wait for its last cleanup and a replacement can stop it. */
  readonly track: (run: ScriptRun) => void
}

/** One script with everything of its launch that it keeps for as long as it runs. */
export interface ScriptLaunch {
  /** The program, or a script that an earlier build saved, which continues from there as background work. */
  readonly program: Extract<HostMessage, { type: "start" }>["program"] | SavedScript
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
  /** Whether a registry can own the script after its call, so that a planned replacement can save it. */
  readonly crosses: boolean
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
  /** Stops the script for a planned replacement, and settles once it takes no further step, its call can answer, and each
   *  open call had its grace (ARCH-RUNTIME-033). `deadline` bounds each of its waits. */
  stopForReplacement(deadline: StopDeadline): Promise<void>
  /** Settles when `stopForReplacement` stopped the script while its call can still wait for it. */
  readonly stopped: Promise<void>
  /** How the stopped script is saved, as the process that its session tracks. */
  crossing(processId: string): CrossingWork
  /** The next build continues the script, so its end here is no end of it. */
  readonly saved: () => boolean
  /** The engine of this build refused the state of the saved script, which took no step here. */
  readonly unreadable: () => boolean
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

/** The text for a script that a stop of the runtime finds before its first step, or that comes after the stop began. */
export const RUNTIME_STOPS = "Flywheel is closing or restarting, so this script was not started. Run it again."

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
  const saved = "header" in launch.program ? launch.program : undefined
  /** When this build took the script up. */
  const openedAtMs = Date.now()
  const startedAtMs = saved?.startedAtMs ?? openedAtMs
  const calls: ExecuteCall[] = saved?.header.calls.map((call) => ({ ...call })) ?? []
  let batch: NestedToolDispatchBatch | undefined
  let ended: Ended | undefined
  /** Whether a saved script took up its calls here. */
  let begun = false
  let unreadable = false
  /** Aborts when a planned replacement stops the script. */
  const stopping = new AbortController()
  const finished = Promise.withResolvers<Ending>()
  /** Aborts the waits and the nested calls of the script once it ended. */
  const over = new AbortController()
  // The first ending wins. It records the calls still running before the abort that ends them can settle them.
  const end = (how: Ended): void => {
    if (ended !== undefined) return
    ended = how
    finished.resolve({ ended: how, running: batch?.unsettled() ?? [], outliving: batch?.outliving() ?? [], calls: calls.map((call) => ({ ...call })) })
    endWait()
    unreadable = saved !== undefined && !begun && how.kind === "result" && how.ending === "crashed"
    // A script that ends before it took up its calls ends as any other one, so it stops the commands that it waits for.
    if (saved && !begun && !unreadable && !stopping.signal.aborted) {
      for (const { state } of saved.header.waiting) if (state.kind === "command") saved.stopCommand(state.processId)
    }
    over.abort(new Error(how.kind === "result" ? "The script ended." : how.message))
  }
  const stop = (message: string): void => end({ kind: "interrupted", message })
  const onHostClosed = (): void => stop(errorMessage(host.closed.reason))
  if (host.closed.aborted) onHostClosed()
  else host.closed.addEventListener("abort", onHostClosed, { once: true })

  const started = Promise.withResolvers<void>()
  const logs = createLogMirror(launch.emitOutput, limits, saved?.header.output)
  let background = saved !== undefined
  const stopDeadline = Promise.withResolvers<StopDeadline>()
  const stopped = Promise.withResolvers<void>()
  const moved = Promise.withResolvers<void>()
  const graceEnded = Promise.withResolvers<void>()
  const deadlineAtMs = launch.timeoutMs === undefined ? undefined : startedAtMs + launch.timeoutMs
  const save = createScriptSave({ context, limits, tools: launch.tools, outputTokens: launch.outputTokens, deadlineAtMs, toolUseId: parentToolUseId })
  let awaits: CrossingWork["awaits"] = () => false
  /** Settles once a stopped script had its time to give its state. */
  const noAnswer = stopDeadline.promise.then(({ wait }) => wait(new Promise(() => {}))).then(() => "no answer" as const)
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
  let activeMs = saved?.header.activeMs ?? 0
  const bash = context.capabilities?.("bash") === true
  const endForWorkerTime = (): void => end({ kind: "timeout", message: workerTimeMessage(limits.activeMs, bash) })
  const share = saved?.share ?? host.suspendedShare()
  const waitSignal = AbortSignal.any([over.signal, stopping.signal])
  const takeSlot = () => host.admission.acquire(context.sessionId ?? context.artifactScopeId, waitSignal)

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
      (lease, exit) => Effect.promise(async () => {
        const released = lease.release(Exit.isSuccess(exit) ? verdict : Exit.hasInterrupts(exit) ? "interrupted" : "failed")
        // No script takes a slot after a planned stop began, and the pool waits for its Workers as it closes.
        if (!stopping.signal.aborted) await released
      }),
    ))
    if (Exit.isFailure(leased)) {
      end({ kind: "failed", message: `Code runtime could not start: ${errorMessage(Cause.squash(leased.cause))}` })
      return undefined
    }
    const { worker } = leased.value
    const bytes = state?.byteLength
    const startedAt = performance.now()
    const onStarted = (): void => {
      if (!bridge.begin()) return
      begun = true
      started.resolve()
      if (bytes !== undefined) log.debug("script resumed", { toolUseId: parentToolUseId, bytes, ms: performance.now() - startedAt })
    }
    const attached = yield* Effect.acquireRelease(
      Effect.sync(() => bridge.attach(worker, onStarted)),
      ({ detach }) => Effect.sync(detach),
    )
    const { maxToolCalls, maxLogBytes, maxTextBytes, maxHeapDeltaBytes, heapSampleMs, suspendAfterMs } = limits
    const { revision, descriptors, namespaces } = launch.tools
    const held = revision !== undefined && heldRevisions.get(worker) === revision
    const start: HostMessage = {
      type: "start",
      program: state !== undefined || "header" in launch.program ? { state: state ?? new Uint8Array(0) } : launch.program,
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
    const left = yield* Effect.promise(() => Promise.race([finished.promise, attached.suspended, noAnswer]))
    clearTimeout(clock)
    activeMs += performance.now() - workerSince
    workerSince = undefined
    if (left === "no answer") {
      verdict = "interrupted"
      return { unsaved: "it did not stop in time, as a script that reads a web response does not" }
    }
    if ("ended" in left) {
      verdict = verdictOf(left.ended)
      return undefined
    }
    if ("tooLarge" in left) {
      verdict = "interrupted"
      return { unsaved: `its state takes ${left.tooLarge} bytes, more than the limit of ${limits.maxSuspendedBytes}` }
    }
    verdict = "reuse"
    log.debug("script suspended", { toolUseId: parentToolUseId, bytes: left.state.byteLength, ms: left.ms })
    return { state: left.state }
  }))

  // The scope acquires the log mirror and the nested batch and releases them in
  // reverse on every exit: the batch aborts and joins every nested call and
  // publishes missing terminals, and the logs flush once. The batch has this
  // one close owner, so no exit path can settle before its join.
  const program = (state: ToolStateBatch | undefined, firstSlot: (() => void) | undefined) => Effect.scoped(Effect.gen(function* () {
    const snapshot = saved?.header.toolState ?? state?.values() ?? []
    yield* Effect.addFinalizer(() => Effect.sync(() => logs.close()))
    const opened = yield* Effect.acquireRelease(Effect.sync(() => launch.createBatch({
      tools: launch.tools.callable,
      functions: launch.tools.functions,
      parentToolUseId,
      ...(context.modelRequestId ? { modelRequestId: context.modelRequestId } : {}),
      signal: over.signal,
      onNestedStart: logs.publish,
      ...(saved ? { firstCall: saved.header.nextCall } : {}),
    })), (acquired) => Effect.promise(() => {
      const closed = Effect.runPromise(acquired.close({ leaveChildren: save.outcome() === "saved" }))
      // A call that ignores its abort holds no planned stop.
      return Promise.race([closed, stopDeadline.promise.then(({ wait }) => wait(closed))])
    }))
    batch = opened
    yield* Effect.addFinalizer(() => Effect.sync(() => share.hold(0)))
    const bridge = createBridge({
      batch: opened, functions: launch.tools.functions, logs, limits, share, calls, over: over.signal, end, scriptId: parentToolUseId,
      isShell: (name) => launch.tools.callable.get(name)?.action === "shell_exec",
      liveCommand: (toolUseId) => [...context.backgroundTasks?.liveCommands().values() ?? []].find(({ meta }) => meta.toolUseId === toolUseId)?.meta.id,
      restored: saved && { ...saved, ...saved.header },
    })
    awaits = bridge.awaits
    stopping.signal.addEventListener("abort", () => bridge.stop(), { once: true })
    if (stopping.signal.aborted) bridge.stop()
    let left: Left | undefined = saved ? { state: saved.state } : firstSlot && (yield* runOnWorker(bridge, snapshot, undefined, firstSlot))
    // A saved script can be in the middle of a computation, so it goes on at once. Any other one waits for an answer.
    let ready = saved ? Promise.resolve() : bridge.untaken()
    while (left !== undefined && "state" in left && !stopping.signal.aborted) {
      // A busy host can take a suspension a little after the limit passed.
      if (activeMs >= limits.activeMs) endForWorkerTime()
      // A suspended script that ends takes no Worker again, also when it ends as its slot comes free.
      const answered = ready
      const slot = yield* Effect.promise(() => awaitWithAbortSignal(answered, waitSignal).then(takeSlot).catch(() => undefined))
      if (waitSignal.aborted) slot?.()
      if (slot === undefined || waitSignal.aborted) break
      left = yield* runOnWorker(bridge, snapshot, left.state, slot)
      ready = bridge.untaken()
    }
    if (stopping.signal.aborted && ended === undefined) {
      stopped.resolve()
      const deadline = yield* Effect.promise(() => stopDeadline.promise)
      yield* Effect.promise(() => deadline.wait(bridge.settled()))
      graceEnded.resolve()
      const requested = yield* Effect.promise(() => Promise.race([save.requested, finished.promise.then(() => undefined)]))
      if (requested) {
        const refused = yield* Effect.promise(() => save.write(requested, { left: left ?? { unsaved: "it did not start" }, batch: opened, bridge, logs, calls, toolState: snapshot, activeMs }, deadline))
        end({ kind: "interrupted", message: refused === undefined ? "The next build continues the script." : `The script ended because Flywheel was replaced, and its state could not be saved: ${refused}.` })
      }
    }
    const finish = yield* Effect.promise(() => finished.promise)
    const { ended: how } = finish
    const returned = how.kind === "result" && how.ending === "returned" ? how : undefined
    const outcome = how.kind === "result" ? how.outcome : how.kind === "interrupted" ? "interrupted" : "error"
    const saves = returned !== undefined && !background
    const sections = {
      ...codeModeSections(how.kind === "result" ? how.sections : { failure: how.message }, logs.snapshot()),
      ...((state || saved) && !saves ? { notes: background ? `${NOT_SAVED}, because it ended in the background.` : `${NOT_SAVED}.` } : {}),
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
    const deadline = deadlineAtMs === undefined ? undefined : setTimeout(() => end({ kind: "timeout", message: `Execution timed out after ${timeoutMs}ms.` }), Math.max(0, deadlineAtMs - openedAtMs))
    try {
      if (saved) return await Effect.runPromise(program(undefined, undefined))
      const release = await takeSlot()
      try {
        const state = context.openToolState && await awaitWithAbortSignal(context.openToolState(), waitSignal)
        waitSignal.throwIfAborted()
        return await Effect.runPromise(program(state, release))
      } finally {
        release()
      }
    } catch (error) {
      // A planned replacement found the script before its first step, so nothing of it is lost.
      if (ended === undefined && stopping.signal.aborted && error === stopping.signal.reason) return { outcome: "error", content: RUNTIME_STOPS }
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
  const run: ScriptRun = {
    startedAtMs,
    started: started.promise,
    done,
    stop,
    moveToBackground() {
      if (ended !== undefined) return false
      background = true
      moved.resolve()
      return true
    },
    async stopForReplacement(deadline) {
      stopDeadline.resolve(deadline)
      stopping.abort(new Error("Flywheel is being replaced."))
      const settled = done.then(() => {}, () => {})
      const left = Promise.all([graceEnded.promise, ...(launch.crosses && !background ? [moved.promise] : [])])
      // A script that already ended can still join a call that does not end.
      const joined = finished.promise.then(() => deadline.wait(settled))
      await Promise.race([left, settled, joined])
    },
    stopped: stopped.promise,
    crossing: (processId) => ({
      module: "code-mode",
      // A script that cannot be saved waits for nothing any more.
      awaits: (command) => save.outcome() !== "refused" && awaits(command),
      save: (path, write) => save.ask(processId, path, write, done.catch(() => {})),
    }),
    saved: () => save.outcome() === "saved",
    unreadable: () => unreadable,
    usage: () => ({ activeMs: Math.round(activeMs + (workerSince === undefined ? 0 : performance.now() - workerSince)), calls: calls.length }),
    progress: {
      workerWait: {
        heldMs: (untilMs = Date.now()) => Math.max(0, Math.min(waitedUntilMs ?? untilMs, untilMs) - openedAtMs),
        hold: forWorker,
        wait: forWorker,
      },
      latestOutput: logs.latest,
    },
  }
  host.track(run)
  return run
}
