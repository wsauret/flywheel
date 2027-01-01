import { Result } from "effect"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { answerSchema, checkAnswer, type AnswerSchema } from "../../../infra/definitions/answer-schema.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs, logCompletion } from "../../../infra/diagnostics/operation-log.js"
import { awaitWithAbortSignal } from "../../../infra/timing/abort.js"
import { cutCallText } from "../../agent-runtime/background-execution/command-end.js"
import { awaitChildSlot, type ChildSlotReservation } from "../../agent-runtime/request/module-services/child-slot-registry.js"
import { toScriptValue } from "../../agent-runtime/tools/results/script-value.js"
import type { DispatchedToolContext, RuntimeToolInput, ToolResult } from "../../agent-runtime/tools/types.js"
import { reconcileParentCompletion } from "./execution/parent-delivery.js"
import { createSubagentDispatch } from "./execution/tool.js"
import type { ChildLaunch, SubagentLaunch } from "./execution/dispatch/control-actions.js"
import type { SubagentDispatchDeps } from "./execution/dispatch/dispatch-deps.js"
import { liveChildRun, onLiveSessionRemoved, whenLiveChildRun } from "../../session/control/live-session-control.js"
import { readSessionMetadata } from "../../session/metadata/catalog/session-metadata-store.js"
import { acceptedHandoff } from "./history/subagent-run-recovery.js"
import { readSubagentRuns } from "./history/subagent-run-projection.js"
import type { SubagentRunEntry } from "./history/subagent-run-types.js"

const log = Log.create({ service: "subagent-script" })

/** A wait for a free slot that ran this long is recorded at INFO. */
const SLOW_SLOT_WAIT_MS = 10_000

/** A dispatch states why it is worth a subagent. A script's own text shows that already, so agent() asks for no reason. */
const RATIONALE = "A script started this subagent and reads its result."

type Settlement = Awaited<ReturnType<ChildLaunch["settlement"]>>

const NEVER_STARTED: ToolResult = { outcome: "interrupted", content: "The script ended before a subagent slot was free, so the subagent never started." }

const failed = (content: string) => ({ outcome: "error", content }) satisfies ToolResult

/** Runs one agent() call of a script: it prepares an ordinary child, waits for a free child slot, launches the child in
 *  it, and waits for the child's result, which only the script reads (ARCH-SESSIONS-056). The child runs on the
 *  session's lifetime. When the script ends first, only this wait ends, and the child reports to the conversation by its
 *  notice. A call that an earlier build made waits for its own child again. */
export function createScriptAgent(deps: SubagentDispatchDeps): (input: RuntimeToolInput, context: DispatchedToolContext) => Promise<ToolResult> {
  const dispatch = createSubagentDispatch(deps)
  /** Prepares one launch at a time, so the calls ask for their slots in call order. */
  const requests = createOrderedLane()
  let reportQueued = false
  /** Reports the children that no script reads to the conversation, once for the calls whose records settle together. */
  const report = (): void => {
    if (reportQueued) return
    reportQueued = true
    queueMicrotask(() => {
      reportQueued = false
      reconcileParentCompletion(deps)
    })
  }
  return async (scriptInput, context) => {
    const { script, signal, parentToolUseId } = context
    if (!script || !parentToolUseId) throw new Error("agent() runs only for a call of a script")
    /** The record of the call decides who reads the child's result. */
    const deliver = (childRunId: string): void => {
      void script.recorded.then((outcome) => {
        if (outcome === "ok") deps.backgroundTasks.retireReadSubagent(childRunId)
        else report()
      })
    }
    if (script.reconnects !== undefined) {
      const endAgain = deps.childSlots.scriptWaits?.(parentToolUseId)
      try {
        return await waitAgain(deps.sessionEventStore, script.reconnects, context, deliver)
      } finally {
        endAgain?.()
      }
    }
    // Until the launch, the call has no effect that a script could leave behind.
    script.outlives([])
    let endWait: (() => void) | undefined
    const request = await requests.run(async () => {
      if (signal?.aborted) return { ok: false as const, error: NEVER_STARTED }
      // The parent's context is not reserved for the result, because the script reads it (`contextAdmission`).
      const prepared = await dispatch.prepare({ ...scriptInput, rationale: RATIONALE }, { ...context, contextAdmission: undefined, signal: context.backgroundSignal })
      if (!prepared.ok) return prepared
      endWait = deps.childSlots.scriptWaits?.(parentToolUseId)
      return { ok: true as const, prepared, acquisition: deps.childSlots.acquire() }
    })
    if (!request.ok) return request.error
    const { prepared, acquisition } = request
    try {
      const reservation = await freeSlot(acquisition, deps.sessionId, context)
      if (!reservation || signal?.aborted) {
        reservation?.release()
        return NEVER_STARTED
      }
      const named = (childSessionId: string): string => childName(prepared.publication.description, childSessionId)
      deliver(prepared.childRunId)
      // The publication can take effect from here on. Once it did, the child reports by itself when the script ends.
      script.outlives(undefined)
      const launch = await dispatch.launchInSlot(prepared, reservation, (childSessionId) => { script.outlives([named(childSessionId)], childSessionId) })
        .catch((error: unknown): SubagentLaunch => ({ ok: false, error: failed(errorMessage(error)) }))
      if (!launch.ok) {
        reservation.release()
        return launch.error
      }
      return await readResult(launch.settlement(), named(launch.childSessionId), prepared.answer, signal)
    } finally {
      endWait?.()
    }
  }
}

/** Waits for the slot, so a script never publishes more children than can run (ARCH-SESSIONS-056). Undefined when the
 *  script ended first. */
async function freeSlot(acquisition: ChildLaunch["acquisition"], sessionId: string, { signal, toolUseId }: DispatchedToolContext): Promise<ChildSlotReservation | undefined> {
  const start = performance.now()
  const reservation = await awaitChildSlot(acquisition, signal)
  if (acquisition.status === "queued") {
    logCompletion(log, reservation ? "script waited for a subagent slot" : "script ended while it waited for a subagent slot", { sessionId, toolUseId, position: acquisition.position, limit: acquisition.limit }, { durationMs: durationMs(start), slowMs: SLOW_SLOT_WAIT_MS })
  }
  return reservation
}

const childName = (description: string, childSessionId: string): string => `subagent ${JSON.stringify(description)} (session ${childSessionId})`

/** Waits for the child of a call that an earlier build made, from the child's own records: the child can have ended while
 *  no script waited for it, and otherwise its saved run continues in this build under the same id. */
async function waitAgain(store: AsyncEventStateReadSurface | undefined, childSessionId: string, { signal, toolUseId }: DispatchedToolContext, deliver: (childRunId: string) => void): Promise<ToolResult> {
  if (!store) return failed(cutCallText("agent"))
  // A retry continues the launch assignment. Its first completion closes
  // the wait even when later assignments reuse the same tool id.
  const runs = await readSubagentRuns(store, childSessionId)
  const saved = runs.find((run) => run.status === "completed") ?? runs.at(-1)
  if (!saved || saved.toolUseId !== toolUseId) return failed(cutCallText("agent"))
  deliver(saved.childRunId)
  const settlement = endOfRun(store, saved, signal).then(async (run): Promise<Settlement> => {
    const { status, result: content = "" } = run
    if (status === "completed") {
      const handoff = await acceptedHandoff(store, run)
      return { result: { status, content }, ...(handoff ? { handoff } : {}) }
    }
    return { result: { status: status === "paused" || status === "created" ? "interrupted" : status, content } }
  })
  const answer = saved.answerSchema === undefined ? undefined : answerSchema(saved.answerSchema)
  return await readResult(settlement, childName(saved.description, childSessionId), answer && Result.isSuccess(answer) ? answer.success : undefined, signal)
}

/** The run of the child once it does not run any more, or once this build ended its owed turn without a start. */
async function endOfRun(store: AsyncEventStateReadSurface, saved: SubagentRunEntry, signal: AbortSignal | undefined): Promise<SubagentRunEntry> {
  if (saved.status !== "created") return saved
  const { childSessionId, childRunId } = saved
  while (true) {
    const left = Promise.withResolvers<void>()
    // Observed before the read, so an end between the two is not missed.
    const unobserve = onLiveSessionRemoved(store, (sessionId) => { if (sessionId === childSessionId) left.resolve() })
    const started = whenLiveChildRun(store, childSessionId)
    try {
      // Read first, because a run records its end before its session goes inactive.
      const session = await readSessionMetadata(store, childSessionId)
      const run = (await readSubagentRuns(store, childSessionId)).find((attempt) => attempt.childRunId === childRunId)
      if (run === undefined) throw new Error("the child's record is gone")
      if (run.status !== "created") return run
      // The runtime starts only a child whose session is active.
      if (session?.lifecycleState !== "active" && !liveChildRun(store, childSessionId)) return { ...run, status: "interrupted" }
      await awaitWithAbortSignal(Promise.race([started.active, left.promise]), signal)
      // The run can have left again while the read ran.
      if (liveChildRun(store, childSessionId)) await awaitWithAbortSignal(left.promise, signal)
    } finally {
      unobserve()
      started.cancel()
    }
  }
}

/** What the script gets once the child `named` ended, or once the script did. */
async function readResult(settlement: Promise<Settlement>, named: string, answer: AnswerSchema | undefined, signal: AbortSignal | undefined): Promise<ToolResult> {
  let end: Settlement
  try {
    end = await awaitWithAbortSignal(settlement, signal)
  } catch (error) {
    if (signal?.aborted) return { outcome: "interrupted", content: `The script ended first. The ${named} goes on and reports by itself in a notice.` }
    return failed(`The end of the ${named} could not be recorded: ${errorMessage(error)}`)
  }
  const { status, content } = end.result
  if (status === "interrupted") return { outcome: "interrupted", content: `The ${named} was interrupted before it finished. A Resume continues it, and its result then arrives in a notice.` }
  if (status !== "completed") return failed(`The ${named} ended ${status}, so it did not finish its work. What it left:\n\n${content}`)
  if (!answer) return { outcome: "ok", content, scriptValue: end.handoff ?? { summary: content } }
  const checked = checkAnswer(answer, end.handoff)
  if (Result.isFailure(checked)) return failed(`The ${named} completed without an answer that matches the schema:\n${checked.failure}\n\nIts result:\n\n${content}`)
  return { outcome: "ok", content, scriptValue: toScriptValue(checked.success) }
}
