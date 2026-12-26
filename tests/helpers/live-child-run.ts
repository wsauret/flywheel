import type { AsyncEventStateReadSurface } from "../../src/infra/substrate/store/event-store-types"
import type { ControlInterruption, TurnInterruption } from "../../src/orchestration/session/conversation/turn-end-record"
import { liveChildRun, registerLiveSessionControl } from "../../src/orchestration/session/control/live-session-control"
import { createBackgroundWorkRegistry } from "../../src/orchestration/session/control/background-work/background-work"

/** Registers a subagent run as live in this process, as a dispatch does,
 *  with a control that refuses messages and whose interrupt cuts the run.
 *  Returns the unregistration. */
export function registerTestChildRun(store: AsyncEventStateReadSurface, run: {
  readonly sessionId: string
  readonly runId: string
  readonly parentSessionId: string
  readonly parentConversationId: string
  readonly parentToolCallId: string
  readonly stop?: (by: "person" | "agent" | "deletion") => void
  readonly interrupt?: (by: TurnInterruption) => Promise<void>
  readonly interruptedBy?: ControlInterruption
  readonly settled?: Promise<void>
}): () => void {
  const { sessionId, stop, interrupt, settled, ...binding } = run
  return registerLiveSessionControl(store, {
    sessionId,
    state: async () => "running",
    ...(settled ? { settled } : {}),
    child: { ...binding, modules: async () => undefined, backgroundTasks: createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: () => {} }), terminateBackgroundWork: () => false, stop: stop ?? (() => {}), interrupt: async (by) => { await interrupt?.(by); return true }, progress: () => ({ toolUses: 0, totalTokens: 0, startedAtMs: 0 }) },
    deliver: async () => ({ status: "refused", reason: "settled" }),
    notify: async () => false,
  })
}

/** The one Interrupt of a live subagent run, by `by`, as the supervisor's
 *  `interruptSession` makes it. */
export function interruptLiveChild(reader: AsyncEventStateReadSurface, by: ControlInterruption = "person"): (sessionId: string) => Promise<boolean> {
  return async (sessionId) => await liveChildRun(reader, sessionId)?.child.interrupt(by) ?? false
}
