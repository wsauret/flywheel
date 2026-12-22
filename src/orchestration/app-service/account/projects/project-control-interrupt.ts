import type { FrontendMutation, MutationResult } from "../../../../protocol/runtime/app-service-types.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { resolveWorkflowInterrupt } from "../../../session/control/messaging/workflow-addressing.js"
import { ProjectExecutionChannelDetached } from "../../executor/project-execution-channel.js"
import type { ProjectStateSessionManager } from "../../project-state/project-state-sessions.js"
import type { OrderedLane } from "../../../../infra/async/ordered-lane.js"

export const PROJECT_CLOSING = "This project is closing."

export type ProjectInterrupt = Extract<FrontendMutation, { type: "chat.interrupt" | "workflow.interrupt" | "subagent.interrupt" }>

export interface ProjectInterruptOptions {
  readonly state: { readonly sessions: Pick<ProjectStateSessionManager, "interruptOwed"> }
  /** The project's executor ended, and none that a restart starts is ready. */
  readonly executionPaused?: () => boolean
  readonly restartScheduled?: () => boolean
  readonly executionClosing?: () => boolean
  /** Takes a state-only write in the same lane as executor admission. */
  readonly orderInterrupt?: OrderedLane["run"]
  readonly awaitGenerationRecovery: () => Promise<void>
  /** The same promise for an ended generation until another generation takes over.
   *  Resolves when repair succeeds, however many attempts it takes. */
  readonly generationRecovered?: () => Promise<void>
  /** Registers the interrupt as waiting for the serving generation, so one
   *  proven wedged is ended. Returns its release. */
  readonly awaitAnswer?: () => () => void
  /** The attempts of a workflow that an interrupt reaches, from committed control. */
  readonly resolveWorkflowInterrupt: (workflowId: string, targets?: readonly string[]) => ReturnType<typeof resolveWorkflowInterrupt>
}

/** A person's interrupt, which holds until it is applied. The serving
 *  executor cuts running work. When it ends before it answers, the interrupt
 *  goes to the executor that follows, or, while the project is paused, the
 *  state Worker ends the work that would continue. A recovery that fails is
 *  the caller's answer, and the interrupt still applies once it succeeds. */
export async function dispatchProjectInterrupt(
  options: ProjectInterruptOptions,
  command: ProjectInterrupt,
  dispatchToExecutor: (command: ProjectInterrupt) => Promise<MutationResult<ProjectInterrupt>>,
  /** Input of the same session that waits for a restart, which goes first. */
  after: Promise<void> | undefined,
): Promise<MutationResult<ProjectInterrupt>> {
  const { state } = options
  const workflow = command.type === "workflow.interrupt"
  const recoveryFailed = Promise.withResolvers<never>()
  const paused = () => options.executionPaused?.() && !options.restartScheduled?.()

  /** Resolves the targets before taking a turn with executor admission. */
  const interruptAtRest = async (sentBefore: boolean): Promise<MutationResult<ProjectInterrupt> | undefined> => {
    const recovered = options.generationRecovered?.()
    options.awaitGenerationRecovery().catch((error: unknown) => { recoveryFailed.reject(error) })
    await recovered
    const reached = workflow ? await options.resolveWorkflowInterrupt(command.workflowId, command.targets) : undefined
    const write = async (): Promise<MutationResult<ProjectInterrupt> | undefined> => {
      if (options.executionClosing?.()) throw new Error(PROJECT_CLOSING)
      if (!paused() || options.generationRecovered?.() !== recovered) return undefined
      if (!workflow) {
        await state.sessions.interruptOwed(command.sessionId)
        return command.type === "chat.interrupt" ? { ok: true, sessionId: command.sessionId } : { ok: true }
      }
      if (reached?.ok === false) return { kind: "interrupt", interrupted: false, reason: reached.refusal }
      const recorded = await state.sessions.interruptOwed(command.workflowId, reached?.attemptIds)
      // The executor that ended can have recorded the interrupt before it answered.
      return { kind: "interrupt", interrupted: recorded || sentBefore }
    }
    return await (options.orderInterrupt?.(write) ?? write())
  }

  const apply = async (): Promise<MutationResult<ProjectInterrupt>> => {
    await after
    let sent = false
    for (;;) {
      if (options.executionClosing?.()) throw new Error(PROJECT_CLOSING)
      if (paused()) {
        const result = await interruptAtRest(sent)
        if (result !== undefined) return result
        continue
      }
      try {
        return await dispatchToExecutor(command)
      } catch (error) {
        // A detached channel can reconnect to the same executor.
        if (options.executionClosing?.() || (!options.executionPaused?.() && !(error instanceof ProjectExecutionChannelDetached))) throw error
        sent = true
      }
    }
  }

  const release = options.awaitAnswer?.()
  const applied = apply()
  applied.finally(release).catch(() => {})
  try {
    return await Promise.race([applied, recoveryFailed.promise])
  } catch (error) {
    // A refusal is the caller's answer, never a project alert.
    const reason = errorMessage(error)
    return workflow ? { kind: "interrupt", interrupted: false, ...(reason ? { reason } : {}) } : { ok: false, error: reason }
  }
}
