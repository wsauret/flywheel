import type { FrontendMutation, MutationResult } from "../../../../protocol/runtime/app-service-types.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { resolveWorkflowInterrupt, WorkflowInterruptSelection } from "../../../session/control/messaging/workflow-addressing.js"
import { ProjectExecutionChannelDetached } from "../../executor/project-execution-channel.js"
import { ProjectExecutorInterruptLost, type ProjectGenerationWaiter } from "../../executor/project-executor-generations.js"
import type { ProjectStateSessionManager } from "../../project-state/project-state-sessions.js"

type Interrupt = Extract<FrontendMutation, { type: "chat.interrupt" | "workflow.interrupt" }>

export interface ProjectInterruptOptions {
  readonly state: { readonly sessions: Pick<ProjectStateSessionManager, "interruptOwed"> }
  /** A paused project can record a durable interrupt without opening an executor. */
  readonly executionPaused?: () => boolean
  readonly restartScheduled?: () => boolean
  readonly awaitGenerationRecovery: () => Promise<void>
  /** Watches a wedged generation until its recovery has settled or the caller withdraws. */
  readonly endIfWedged: (input: { readonly signal: AbortSignal; readonly waiter: ProjectGenerationWaiter }) => Promise<void>
  /** Freezes the selected attempts against committed control before dispatch. */
  readonly resolveWorkflowInterrupt: (workflowId: string, targets?: readonly string[]) => ReturnType<typeof resolveWorkflowInterrupt>
}

/** A person's interrupt follows its selected work through a closed generation. */
export async function dispatchProjectInterrupt(
  options: ProjectInterruptOptions,
  command: Interrupt,
  dispatchToExecutor: (command: Interrupt) => Promise<MutationResult<Interrupt>>,
  restartFor: (sessionId: string) => Promise<void> | undefined,
): Promise<MutationResult<Interrupt>> {
  const { state } = options
  const pausedWithoutRestart = () => options.executionPaused?.() && !options.restartScheduled?.()
  const workId = command.type === "workflow.interrupt" ? command.workflowId : command.sessionId
  const interrupted: MutationResult<typeof command> = command.type === "workflow.interrupt" ? { kind: "interrupt", interrupted: true } : { ok: true, sessionId: command.sessionId }
  const withdraw = new AbortController()
  try {
    let selection: WorkflowInterruptSelection | undefined
    if (command.type === "workflow.interrupt") {
      const resolved = await options.resolveWorkflowInterrupt(workId, command.targets)
      if (!resolved.ok) return { kind: "interrupt", interrupted: false, reason: resolved.refusal }
      selection = resolved.selection
    }
    const interruptOwed = () => selection === undefined
      ? state.sessions.interruptOwed(workId)
      : state.sessions.interruptOwed(workId, undefined, selection)
    const applyEndedInterrupt = async (): Promise<MutationResult<typeof command>> => {
      await options.awaitGenerationRecovery()
      if (options.executionPaused?.()) await interruptOwed()
      return interrupted
    }
    let ended: Promise<MutationResult<typeof command>> | undefined
    const cutByEnd = () => {
      ended ??= applyEndedInterrupt()
      return ended
    }
    // A detached channel can reconnect to the same executor. Only its
    // confirmed end switches this exact interrupt to durable recovery.
    const cooperative = async (): Promise<MutationResult<typeof command>> => {
      for (;;) {
        try {
          return await dispatchToExecutor(command)
        } catch (error) {
          if (error instanceof ProjectExecutorInterruptLost) {
            await error.recovered
            return interrupted
          }
          if (options.executionPaused?.()) return cutByEnd()
          if (!(error instanceof ProjectExecutionChannelDetached)) throw error
        }
      }
    }
    // Arm before waiting for input queued on a generation that may wedge.
    const waiter = selection === undefined ? { kind: "interrupt" as const, sessionId: workId } : { kind: "interrupt" as const, workflowInterrupt: selection }
    const escalation = options.endIfWedged({ signal: withdraw.signal, waiter }).then(cutByEnd)
    const chain = restartFor(workId)
    if (chain !== undefined && await Promise.race([chain.then(() => false), escalation.then(() => true)])) return interrupted
    if (pausedWithoutRestart()) await options.awaitGenerationRecovery()
    if (pausedWithoutRestart()) {
      const recorded = await interruptOwed()
      return command.type === "workflow.interrupt" ? { kind: "interrupt", interrupted: recorded } : interrupted
    }
    return await Promise.race([cooperative(), escalation])
  } catch (error) {
    // A refusal is the caller's answer, never a project alert.
    const reason = errorMessage(error)
    return command.type === "workflow.interrupt" ? { kind: "interrupt", interrupted: false, ...(reason ? { reason } : {}) } : { ok: false, error: reason }
  } finally { withdraw.abort() }
}
