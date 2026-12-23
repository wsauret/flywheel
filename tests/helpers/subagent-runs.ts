import { buildDurableSubagentCreated } from "../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import type { DurableSubagentRunCreateInput } from "../../src/orchestration/modules/subagents/history/subagent-run-types.js"

/** The run that a dispatch records in the history of its child session. The run id is the id of the parent's call unless `run` names another. */
export function childRunCreated(run: Pick<DurableSubagentRunCreateInput, "childSessionId" | "parentSessionId" | "parentToolCallId"> & Partial<DurableSubagentRunCreateInput>) {
  return buildDurableSubagentCreated({
    childRunId: run.parentToolCallId,
    conversationId: `${run.childSessionId}-conversation`,
    parentConversationId: `${run.parentSessionId}-conversation`,
    persona: { name: "explorer", kind: "persona" },
    capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
    admittedModuleIds: [],
    skillsRevision: 0,
    model: "test-model",
    tools: ["read"],
    executionCwd: "/scratch",
    budget: { maxTurns: 3, maxTokens: 1000 },
    parentDepth: 0,
    description: "Locate it",
    ...run,
  })
}
