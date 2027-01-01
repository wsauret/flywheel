import type { ProjectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import type { ConversationMessage } from "../../../../../infra/providers/llm/conversation/conversation-message.js"
import type { CapabilityAccess, ToolContext } from "../../../../agent-runtime/tools/types.js"
import type { ContextAdmission } from "../../../../agent-runtime/compaction/compaction-policy.js"
import type { ToolOutcome } from "../../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { ModuleId } from "../../../../../protocol/runtime/module-ids.js"
import type { SubagentDispatchDeps } from "./dispatch-deps.js"
import type { BackgroundWorkResult } from "../../../../session/control/background-work/background-work-types.js"
import type { ChildAssignment, ChildSessionResumeAttempt } from "../../../../module-contract/module-seams.js"
import { readSubagentRuns } from "../../history/subagent-run-projection.js"
import type { TurnBudget } from "../../../../../infra/definitions/turn-budget.js"
import { waitWithin, type ResumeWindow } from "../../../../session/control/resume-deadline.js"

export interface SubagentInput {
  [key: string]: unknown
}

export interface SubagentResult {
  content: string
  outcome: ToolOutcome
  deferCompletion?: boolean
}

/** One child whose run started or waits for its slot. */
export interface ChildLaunch {
  readonly acquisition: ReturnType<SubagentDispatchDeps["childSlots"]["acquire"]>
  /** Settles with the run, after its end is recorded: its result, and the handoff that the child submitted. It rejects
   *  when that record was refused. */
  readonly settlement: () => Promise<{ readonly result: BackgroundWorkResult; readonly handoff?: SubagentInput }>
}

/** A published child whose run started or waits for its slot, or the refusal that left none. */
export type SubagentLaunch = {
  readonly ok: true
  readonly childRunId: string
  readonly childSessionId: string
  readonly agentType: string
  readonly description: string
} & ChildLaunch | { readonly ok: false; readonly error: SubagentResult }

export interface SubagentContext {
  readonly repositoryObservers?: ToolContext["repositoryObservers"]
  readonly assignment?: ChildAssignment
  spawnOwned?: ToolContext["spawnOwned"]
  executionCwd: string
  projectRoot: string
  stateDir: ProjectStateDir
  /** The run's lifetime. */
  signal?: AbortSignal
  toolUseId?: string
  modelRequestId?: string
  /** The images of the request that made the call, which its `images` ids name. */
  servedImages?: ToolContext["servedImages"]
  parentToolUseId?: string
  conversationId?: string
  availableTools?: ReadonlySet<string>
  unavailableTools?: ReadonlySet<string>
  artifactScopeId: string
  snapshotConversation?: () => Promise<ConversationMessage[]>
  /** The conversation in which the dispatcher selected user messages. */
  committedTree?: ToolContext["committedTree"]
  contextAdmission?: ContextAdmission
  capabilityAccess?: CapabilityAccess
  /** The deadline window of a Resume (PI-AGENT-140). It bounds only the
   *  waits before the child's publication, which is its commit point, and
   *  never the run: `signal` is the run's lifetime. */
  resumeWindow?: ResumeWindow
}

/** The saved run that a Resume continues: the same run after a cut, or a
 *  new attempt after a run that settled without completing. */
export interface ContinuationTarget {
  readonly childSessionId: string
  readonly childConversationId: string
  readonly childRunId: string
  readonly attempt: ChildSessionResumeAttempt
  readonly interruptionReason?: "runtime_restarted"
  /** Undefined when a script's answer contract gives way to an ordinary handoff. */
  readonly task?: string
  readonly fork?: true
  readonly assignmentAfter?: number
  readonly toolNames: readonly string[]
  readonly personaKind: "general" | "persona"
  readonly capabilityGrant: NonNullable<CapabilityAccess["grant"]>
  readonly admittedModuleIds: readonly ModuleId[]
  readonly skillsRevision: number
  /** The continued run's budget, which `resumeSubagentSession` decides. */
  readonly maxTurns: TurnBudget
  /** The budget that the run's conversation last stated: its recorded one. */
  readonly statedMaxTurns: TurnBudget
  readonly maxTokens: number
  /** The JSON Schema that the run's answer must match (`agent()`). */
  readonly answerSchema?: unknown
  readonly quietSuccess?: true
  readonly needsThisComputer?: true
}

type ContinueDispatch = (
  input: SubagentInput,
  context: SubagentContext,
  deps: SubagentDispatchDeps,
  continuation: ContinuationTarget,
) => Promise<SubagentLaunch>

/** Continues a direct child from its saved inputs and history.
 *  The parent's `process` Resume and a person's Resume control both retain
 *  the original parent binding. A settled attempt, such as a run that
 *  failed, gets a new run without replacing its result. The continued run's
 *  budget is `turnBudget`, the Resume's `max_llm_calls`, when it sets one.
 *  Otherwise a run that ended at its budget, a partial result, continues
 *  with no budget (PI-AGENT-019), and any other run keeps its recorded one. */
export async function resumeSubagentSession(
  childSessionId: string,
  context: SubagentContext,
  deps: SubagentDispatchDeps,
  dispatch: ContinueDispatch,
  turnBudget?: TurnBudget,
): Promise<SubagentResult> {
  const saved = deps.sessionEventStore ? (await waitWithin(context.resumeWindow, "the child's saved run", readSubagentRuns(deps.sessionEventStore, childSessionId))).at(-1) : undefined
  const parentConversationId = saved?.parentConversationId ?? context.conversationId
  if (!parentConversationId) throw new Error("Subagent resume requires a parent conversation id")
  const resume = await waitWithin(context.resumeWindow, "the child's saved run", deps.subagentSessions.prepareResume({
    childSessionId,
    parentSessionId: deps.sessionId,
    parentConversationId,
    ...(context.assignment ? { assignment: context.assignment } : {}),
  }))
  if (!resume.ok) return { content: resume.error, outcome: "error" }
  try {
    if (!deps.agentRegistry.has(resume.run.agentType)) return { outcome: "error", content: `Subagent persona '${resume.run.agentType}' is not available to this caller` }
    const dispatched = await dispatch({
      persona: resume.run.agentType,
      description: resume.run.description,
      rationale: "Resume the direct child from its recorded context.",
      prompt: resume.run.prompt,
      cwd: resume.run.executionCwd,
    }, {
      ...context,
      conversationId: parentConversationId,
      toolUseId: resume.run.parentToolUseId,
      ...(resume.run.modelRequestId ? { modelRequestId: resume.run.modelRequestId } : {}),
    }, deps, {
      childSessionId,
      childConversationId: resume.run.conversationId,
      childRunId: resume.run.childRunId,
      attempt: resume.attempt,
      ...(resume.run.interruptionReason ? { interruptionReason: resume.run.interruptionReason } : {}),
      ...(context.assignment && resume.run.answerSchema !== undefined ? {} : {
        task: resume.run.task,
        ...(resume.run.answerSchema === undefined ? {} : { answerSchema: resume.run.answerSchema }),
      }),
      ...(resume.run.fork ? { fork: true } : {}),
      ...(resume.assignmentAfter === undefined ? {} : { assignmentAfter: resume.assignmentAfter }),
      toolNames: resume.run.promptToolNames,
      personaKind: resume.run.personaKind,
      capabilityGrant: resume.run.capabilityGrant,
      admittedModuleIds: resume.run.admittedModuleIds,
      skillsRevision: resume.run.skillsRevision,
      maxTurns: resume.assignmentBudget ?? turnBudget ?? (resume.run.status === "partial" ? "none" : resume.run.maxTurns),
      statedMaxTurns: resume.run.maxTurns,
      maxTokens: resume.run.maxTokens,
      ...((context.assignment ? context.assignment.quietSuccess : resume.run.quietSuccess) ? { quietSuccess: true } : {}),
      ...(resume.run.needsThisComputer ? { needsThisComputer: true } : {}),
    })
    // A refused dispatch is the answer; reporting "resumed" over it would
    // leave the caller waiting on a child that never started.
    if (!dispatched.ok) return dispatched.error
    return { content: JSON.stringify({ status: "resumed", session_id: childSessionId, id: dispatched.childRunId }), outcome: "ok" }
  } catch (error) {
    return { content: `Subagent resume was not admitted: ${errorMessage(error)}`, outcome: "error" }
  }
}
