import type { ConversationMessage } from "../../../../../infra/providers/llm/conversation/conversation-message.js"
import type { CapabilityAccess, ToolContext } from "../../../../agent-runtime/tools/types.js"
import type { CapabilityCheck } from "../../../../../infra/definitions/capability-text.js"
import type { ContextAdmission } from "../../../../agent-runtime/compaction/compaction-policy.js"
import type { ToolOutcome } from "../../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Schema } from "effect"
import type { ModuleId } from "../../../../../protocol/runtime/module-ids.js"
import type { SubagentDispatchDeps } from "./dispatch-deps.js"
import type { ChildSessionResumeAttempt } from "../../../../module-contract/module-seams.js"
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

export interface SubagentContext {
  spawnOwned?: ToolContext["spawnOwned"]
  executionCwd: string
  projectRoot: string
  signal?: AbortSignal
  toolUseId?: string
  modelRequestId?: string
  /** The images of the request that made the call, which its `images` ids name. */
  servedImages?: ToolContext["servedImages"]
  parentToolUseId?: string
  conversationId?: string
  availableTools?: ReadonlySet<string>
  artifactScopeId: string
  snapshotConversation?: () => Promise<ConversationMessage[]>
  contextAdmission?: ContextAdmission
  capabilityAccess?: CapabilityAccess
  /** The dispatcher's agent check, for the text of a refusal that only it reads. */
  capabilities?: CapabilityCheck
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
  readonly task: string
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
}

type ContinueDispatch = (
  input: SubagentInput,
  context: SubagentContext,
  deps: SubagentDispatchDeps,
  continuation: ContinuationTarget,
) => Promise<SubagentResult>

/** Continues a non-completed direct child from its saved inputs and history.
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
      task: resume.run.task,
      toolNames: resume.run.promptToolNames,
      personaKind: resume.run.personaKind,
      capabilityGrant: resume.run.capabilityGrant,
      admittedModuleIds: resume.run.admittedModuleIds,
      skillsRevision: resume.run.skillsRevision,
      maxTurns: turnBudget ?? (resume.run.status === "partial" ? "none" : resume.run.maxTurns),
      statedMaxTurns: resume.run.maxTurns,
      maxTokens: resume.run.maxTokens,
    })
    // A refused dispatch is the answer; reporting "resumed" over it would
    // leave the caller waiting on a child that never started.
    if (dispatched.outcome !== "ok") return dispatched
    const acknowledgement = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.NonEmptyString }))(JSON.parse(dispatched.content))
    return { content: JSON.stringify({ status: "resumed", session_id: childSessionId, id: acknowledgement.id }), outcome: "ok" }
  } catch (error) {
    return { content: `Subagent resume was not admitted: ${errorMessage(error)}`, outcome: "error" }
  }
}
