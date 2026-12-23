import { expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { recoverSessionMessageProducer, sessionMessageSources } from "../../../../../src/orchestration/session/metadata/session-message-sources.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"

const LAUNCH = { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "launch" }
const COMMON = { label: "Historical", lifecycleState: "inactive", lastUpdated: "2026-10-16T00:00:00.000Z" }

function created(sessionId: string, position: number, version: number, payload: { readonly [key: string]: unknown }) {
  return { id: `created-${position}`, aggregateId: `session:${sessionId}`, sessionId, seq: 0, position, type: "session.created", version, actor: "flywheel", timestamp: position, payload: { ...COMMON, ...payload } }
}

test("a message that names a converted workflow as its sender resolves to the agent session of that exact conversation", async () => {
  const reader = asAsyncEventReadSurface(inMemoryEventReader([
    created("old", 1, 5, { kind: "workflow", command: "workflow", workflowDefinitionId: "implement", launchedFrom: { ...LAUNCH, workflowDefinitionId: "implement" } }),
    created("agent-one", 2, 6, {
      kind: "workflow-agent", command: "workflow-agent", conversationId: "generation-one", launchedFrom: LAUNCH,
      workflowMembership: { kind: "attempt", workflowId: "old", attemptId: "attempt-1" }, importedResources: { workflowId: "old", conversationId: "generation-one" },
    }),
  ]))
  const sources = await sessionMessageSources(reader).replay()
  const sender = (sessionId: string, conversationId: string) => ({ kind: "session" as const, sessionId, conversationId, toolUseId: "ask", hop: 0 })

  expect(recoverSessionMessageProducer(sender("old", "generation-one"), sources)).toEqual(sender("agent-one", "generation-one"))
  expect(recoverSessionMessageProducer(sender("old", "generation-two"), sources))
    .toEqual({ ...sender("old", "generation-two"), recovery: { workflowId: "old", reason: "unresolved" } })
  expect(recoverSessionMessageProducer(sender("agent-one", "generation-one"), sources)).toEqual(sender("agent-one", "generation-one"))
})
