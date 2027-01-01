import type { ModuleId } from "../../../module-contract/module-catalog.js"
import type { WorkflowsMode } from "../../../../protocol/runtime/module-protocol-types.js"
import type { PausedBy } from "../../../../infra/substrate/events/output-blocks.js"
import type { HashMap } from "effect"
import type { TurnBudget } from "../../../../infra/definitions/turn-budget.js"
import type { PublicationReceipts } from "../facts.js"
import type { UnlandedWork } from "../../../../infra/substrate/file-mutations/unlanded-work.js"

type SubagentRunStatus = "created" | "completed" | "partial" | "failed" | "interrupted" | "paused" | "cancelled" | "stopped"
type SubagentInterruptionReason = "runtime_restarted"

export interface DurableSubagentRunCreateInput {
  quietSuccess?: true
  childSessionId: string
  childRunId: string
  conversationId: string
  parentSessionId: string
  parentConversationId: string
  parentToolCallId: string
  modelRequestId?: string
  persona: {
    name: string
    kind: "general" | "persona"
  }
  capabilityGrant: {
    operation: string
    required: readonly ModuleId[]
    capabilities: readonly ModuleId[]
    moduleIds: readonly ModuleId[]
    requireWorkflowConfirmation: boolean
    workflowsMode: WorkflowsMode
    identity: string
  }
  admittedModuleIds: readonly ModuleId[]
  skillsRevision: number
  model?: string
  effort?: string
  tools: readonly string[]
  executionCwd: string
  budget: {
    maxTurns: TurnBudget
    maxTokens: number
  }
  parentDepth: number
  description: string
  fork?: true
  /** The JSON Schema that a script gave for the run's answer. */
  answerSchema?: unknown
  needsThisComputer?: true
}

export interface SubagentPromptInput {
  childRunId: string
  prompt: string
  task: string
  toolNames: ReadonlyArray<string>
}

export interface SubagentCompletionInput {
  publications?: typeof PublicationReceipts.Type
  childRunId: string
  status: Extract<SubagentRunStatus, "completed" | "partial" | "failed" | "cancelled" | "stopped">
  isError: boolean
  modelFailure?: true
  unlanded?: UnlandedWork
  content: string
  durationMs: number
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  reasoningTokens?: number
  totalCostUsd?: number
  toolUses?: number
}

export interface SubagentInterruptionInput {
  childRunId: string
  reason: SubagentInterruptionReason
  recoveryId: string
}

export interface SubagentPauseInput {
  childRunId: string
  /** Version 1 of `subagent.paused` names a person or the runtime. The
   *  parent agent's interrupt is saved as a person's, because the child's
   *  turn end names who interrupted it. */
  pausedBy: Exclude<PausedBy, "agent">
}

export interface SubagentCancelInput {
  childRunId: string
  by: "person" | "agent"
}

export interface SubagentResumeInput {
  childRunId: string
  authorizationId: string
  continuation: number
  /** The budget that an explicit Resume sets; a recovery's continuation keeps the recorded one. */
  maxTurns?: TurnBudget
}

export interface SubagentRunEntry {
  quietSuccess?: true
  /** The attempt a script can take, set by the parent's reconciliation fold. */
  readonly isScriptResult?: boolean
  childSessionId: string
  childRunId: string
  status: SubagentRunStatus
  toolUseId: string
  modelRequestId?: string
  conversationId: string
  parentSessionId: string
  parentConversationId: string
  parentDepth: number
  agentType: string
  personaKind: "general" | "persona"
  capabilityGrant: DurableSubagentRunCreateInput["capabilityGrant"]
  admittedModuleIds: readonly ModuleId[]
  skillsRevision: number
  description: string
  model?: string
  effort?: string
  fork?: true
  /** The JSON Schema that a script gave for the run's answer. */
  answerSchema?: unknown
  needsThisComputer?: true
  /** The budget of the run's latest start: its dispatch, or the explicit Resume that continued it. */
  maxTurns: TurnBudget
  /** The creation budget when a Resume has replaced it. */
  initialMaxTurns?: TurnBudget
  maxTokens: number
  tools: string[]
  executionCwd: string
  prompt?: string
  task?: string
  promptToolNames?: string[]
  createdAt?: number
  promptedAt?: number
  completedAt?: number
  /** Store positions delimit the run's entries in the shared conversation, even with equal timestamps. */
  createPosition?: number
  completionPosition?: number
  createEventId?: string
  promptEventId?: string
  completionEventId?: string
  interruptedAt?: number
  interruptionEventId?: string
  interruptionReason?: SubagentInterruptionReason
  recoveryId?: string
  /** Who paused the run, as `subagent.paused` v1 records it: a person or
   *  the runtime. The child's turn end names the parent agent. */
  pausedBy?: Exclude<PausedBy, "agent">
  pausedAt?: number
  pauseEventId?: string
  continuationCount?: number
  isError?: boolean
  modelFailure?: true
  unlanded?: UnlandedWork
  durationMs?: number
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  reasoningTokens?: number
  totalCostUsd?: number
  toolUses?: number
  resultBytes?: number
  resultSha256?: string
  resultPreview?: string
  result?: string
  publications?: typeof PublicationReceipts.Type
  /** The status a run ended with before a later Cancel made it final. The
   *  run keeps that attempt's result, tokens, and completion time. */
  canceledAfter?: Extract<SubagentRunStatus, "failed" | "partial">
}

export interface SubagentRunState {
  runCount: number
  completedCount: number
  failedCount: number
  interruptedCount: number
  /** The newest active time that the child's session recorded, or zero. */
  activeMs: number
  runs: HashMap.HashMap<string, { readonly entry: SubagentRunEntry; readonly ordinal: number }>
}
