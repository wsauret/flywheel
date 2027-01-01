import { contentEvidence } from "../../../../infra/substrate/runtime-facts/content-evidence.js"
import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { parseSubagentRunFact, type SubagentRunFact } from "../facts.js"
import type {
  SubagentCancelInput,
  SubagentCompletionInput,
  DurableSubagentRunCreateInput,
  SubagentInterruptionInput,
  SubagentPauseInput,
  SubagentPromptInput,
  SubagentResumeInput,
} from "./subagent-run-types.js"

export interface SubagentRunFactWriter {
  record(fact: SubagentRunFact): Promise<StoredFact | null>
}

export function buildDurableSubagentCreated(input: DurableSubagentRunCreateInput): SubagentRunFact {
  return parseSubagentRunFact({
    type: "child_run.created",
    version: 4,
    actor: "flywheel",
    payload: {
      childSessionId: input.childSessionId,
      childRunId: input.childRunId,
      conversationId: input.conversationId,
      parentSessionId: input.parentSessionId,
      parentConversationId: input.parentConversationId,
      parentToolCallId: input.parentToolCallId,
      ...(input.modelRequestId ? { modelRequestId: input.modelRequestId } : {}),
      persona: input.persona,
      capabilityGrant: {
        ...input.capabilityGrant,
        required: [...input.capabilityGrant.required],
        capabilities: [...input.capabilityGrant.capabilities],
        moduleIds: [...input.capabilityGrant.moduleIds],
      },
      admittedModuleIds: [...input.admittedModuleIds],
      skillsRevision: input.skillsRevision,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort ? { effort: input.effort } : {}),
      tools: [...input.tools],
      executionCwd: input.executionCwd,
      budget: input.budget,
      parentDepth: input.parentDepth,
      description: input.description,
      ...(input.fork ? { fork: true } : {}),
      ...(input.answerSchema === undefined ? {} : { answerSchema: input.answerSchema }),
      ...(input.quietSuccess ? { quietSuccess: true } : {}),
      ...(input.needsThisComputer ? { needsThisComputer: true } : {}),
    },
  })
}

export function buildSubagentPrompted(input: SubagentPromptInput): SubagentRunFact {
  return parseSubagentRunFact({
    type: "subagent.prompted",
    version: 3,
    actor: "flywheel",
    payload: {
      childRunId: input.childRunId,
      prompt: input.prompt,
      task: input.task,
      toolNames: [...input.toolNames],
    },
  })
}

export function buildSubagentCompleted(input: SubagentCompletionInput): SubagentRunFact {
  const result = contentEvidence(input.content)
  return parseSubagentRunFact({
    type: "subagent.completed",
    version: 6,
    actor: "flywheel",
    payload: {
      childRunId: input.childRunId,
      status: input.status,
      isError: input.isError,
      ...(input.modelFailure ? { modelFailure: true as const } : {}),
      ...(input.unlanded ? { unlanded: input.unlanded } : {}),
      durationMs: input.durationMs,
      ...(input.totalTokens !== undefined ? { totalTokens: input.totalTokens } : {}),
      ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
      ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
      ...(input.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: input.cacheReadInputTokens } : {}),
      ...(input.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: input.cacheCreationInputTokens } : {}),
      ...(input.reasoningTokens !== undefined ? { reasoningTokens: input.reasoningTokens } : {}),
      ...(input.totalCostUsd !== undefined ? { totalCostUsd: input.totalCostUsd } : {}),
      ...(input.toolUses !== undefined ? { toolUses: input.toolUses } : {}),
      result: input.content,
      publications: input.publications ?? [],
      resultBytes: result.bytes,
      resultSha256: result.sha256,
      resultPreview: result.preview,
    },
  })
}

export function recordSubagentInterrupted(
  writer: SubagentRunFactWriter | null,
  input: SubagentInterruptionInput,
): void {
  if (!writer) return
  void writer.record(parseSubagentRunFact({
    type: "subagent.interrupted",
    version: 1,
    actor: "flywheel",
    payload: {
      childRunId: input.childRunId,
      reason: input.reason,
      recoveryId: input.recoveryId,
    },
  }))
}

export function buildSubagentPaused(input: SubagentPauseInput): SubagentRunFact {
  return parseSubagentRunFact({
    type: "subagent.paused",
    version: 1,
    actor: "flywheel",
    payload: input,
  })
}

export function buildSubagentCanceled(input: SubagentCancelInput): SubagentRunFact {
  return parseSubagentRunFact({
    type: "subagent.canceled",
    version: 1,
    actor: "flywheel",
    payload: input,
  })
}

export function buildSubagentResumed(input: SubagentResumeInput): SubagentRunFact {
  return parseSubagentRunFact({
    type: "subagent.resumed",
    version: 2,
    actor: "flywheel",
    payload: input,
  })
}
