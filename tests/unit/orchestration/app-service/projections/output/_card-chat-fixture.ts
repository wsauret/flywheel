import type { AnyBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { EventStoreAppend } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import type { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import type { Session } from "../../../../../../src/orchestration/session/metadata/schemas.js"
import { publishTestWorkflow, startTestWorkflowMember, succeedTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"
import { projectFolders } from "../../../../../helpers/directories.js"

/** A chat whose transcript holds real cards, as its parent's builder left them. */
export interface CardChat {
  readonly sessionId: string
  readonly session: Session
  /** One settled subagent call per card, each with a completed child that recorded its active time. */
  readonly subagentCards: readonly AnyBlock[]
  /** One card per completed workflow that the chat launched. */
  readonly workflowCards: readonly AnyBlock[]
}

/** Creates a chat in `store` with `cards` settled subagent cards and `cards`
 *  completed workflow cards. The child of subagent card `index` recorded
 *  `1_000 + index` ms of active time. `prompt` is the assignment of each subagent. */
export async function createCardChat(store: ReturnType<typeof createSqliteEventStore>, baseDir: string, cards: number, prompt = "Read files"): Promise<CardChat> {
  const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
  const sessionId = await manager.createChat({ name: "Chat" })
  const session = await manager.read(sessionId)
  if (session?.kind !== "chat") throw new Error("missing chat")
  const { conversationId } = session
  const append = (aggregateSessionId: string, fact: Omit<EventStoreAppend, "aggregateId" | "sessionId" | "timestamp">) =>
    store.append({ ...fact, aggregateId: `session:${aggregateSessionId}`, sessionId: aggregateSessionId, timestamp: Date.now() })
  const subagentCards: AnyBlock[] = []
  const workflowCards: AnyBlock[] = []
  const input = { kind: "dispatch", persona: "explorer", description: "Read files", prompt }
  const inputBytes = Buffer.byteLength(JSON.stringify(input))
  for (let index = 0; index < cards; index += 1) {
    const dispatch = `dispatch-${index}`
    const childSessionId = `${sessionId}-child-${index}`
    append(sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
      toolUseId: dispatch, providerCallId: dispatch, providerToolName: "subagent", modelRequestId: "request-1", toolName: "subagent", input, inputBytes, inputSha256: "sha", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
    } })
    append(sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: dispatch, outcome: "ok" } })
    append(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId, lastUpdated: new Date().toISOString() } })
    append(childSessionId, { type: "child_run.created", version: 4, actor: "flywheel", payload: {
      childSessionId, childRunId: dispatch, conversationId: `${childSessionId}-conversation`, parentSessionId: sessionId, parentConversationId: conversationId, parentToolCallId: dispatch,
      persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: dispatch },
      admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd: baseDir, budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "Read files",
    } })
    append(childSessionId, { type: "session.duration.recorded", version: 1, actor: "flywheel", payload: { accumulatedActiveMs: 1_000 + index } })
    append(childSessionId, { type: "subagent.completed", version: 6, actor: "flywheel", payload: { publications: [],
      childRunId: dispatch, status: "completed", isError: false, durationMs: 10, totalTokens: 20, toolUses: 1, result: "Done", resultBytes: 4, resultSha256: "sha", resultPreview: "Done",
    } })
    subagentCards.push({ kind: "agentGroup", containerKind: "subagent", id: dispatch, toolUseId: dispatch, label: "Subagent", description: "Read files", children: [], totalToolCount: 0, status: "completed", timestamp: 1 })

    const launch = `launch-${index}`
    const workflowId = `${sessionId}-workflow-${index}`
    await publishTestWorkflow(manager, { id: workflowId, name: "Review", workflowDefinitionId: "workflow",
      launchedFrom: { parentSessionId: sessionId, conversationId, workflowDefinitionId: "workflow", toolUseId: launch, description: "Review" } })
    await startTestWorkflowMember(manager, store, workflowId)
    await succeedTestWorkflowMember(manager, store, workflowId)
    append(sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
      toolUseId: launch, providerCallId: launch, providerToolName: "workflow", modelRequestId: "request-1", toolName: "workflow", input: { source: { kind: "path", path: "workflow.workflow.yaml" }, description: "Review" }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
      executionMode: "background", traceKind: "subagent", childHasOwnViewport: true,
    } })
    workflowCards.push({ kind: "agentGroup", containerKind: "workflow", id: launch, toolUseId: launch, label: "Workflow", description: "Review", status: "pending",
      children: [], totalToolCount: 0, linkUri: `flywheel://workflow/${workflowId}`, timestamp: 1 })
  }
  return { sessionId, session, subagentCards, workflowCards }
}
