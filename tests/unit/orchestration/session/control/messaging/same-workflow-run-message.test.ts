import { afterEach, expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types"
import { readUnreadMessages } from "../../../../../../src/orchestration/session/conversation/queued-user-inputs"
import { createSessionMessaging } from "../../../../../../src/orchestration/session/control/messaging/session-messaging"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager"
import { workflowMembershipReader } from "../../../../../../src/orchestration/session/metadata/workflow-membership"
import { workflowAggregateId } from "../../../../../../src/workflows/run/run-facts"
import { replayWorkflowControl } from "../../../../../../src/workflows/vm/recovery/fact-fold"
import { unusedChildSessionControl } from "../../../../../helpers/child-session-control.js"
import { workflowParentBinding } from "../../../../../helpers/workflow-parent"
import { advanceTestWorkflow, cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember, succeedTestWorkflowMember } from "../../_session-manager-fixtures"

afterEach(() => {
  cleanupTmpRoot()
})

// Two subagents, or agents of two workflows of one parent, are siblings too, and their messages stay ordinary peer
// messages (PI-AGENT-085).
test("only a message between two agents of one workflow run says so to its reader", async () => {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const reader = asAsyncEventReadSurface(store)
  const messaging = createSessionMessaging({ manager, projectionReader: reader, eventWriter: asAsyncEventWriter(store) }, unusedChildSessionControl())
  const parent = await manager.createChat({ name: "Parent" })
  const publish = async (name: string) => publishTestWorkflow(manager, { name, laterPhase: true, launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: "fixture-workflow", parentSessionId: parent }) })
  const workflow = await publish("Build")
  const first = await startTestWorkflowMember(manager, store, workflow)
  await succeedTestWorkflowMember(manager, store, workflow)
  const later = replayWorkflowControl(store.read({ aggregateId: workflowAggregateId(workflow) })).attempts.find((attempt) => attempt.state._tag !== "completed")
  if (!later) throw new Error("Expected the attempt of the later phase")
  await advanceTestWorkflow(manager, store, workflow, { type: "ATTEMPT_STARTED", attemptId: later.id, conversationId: "later-conversation" })
  const recipient = (await workflowMembershipReader(reader).attempt(workflow, later.id))?.sessionId
  if (!recipient) throw new Error("Expected the later member")
  const otherRun = await startTestWorkflowMember(manager, store, await publish("Other"))
  const subagent = await publishTestSubagent(manager, root, "helper", parent)

  for (const sessionId of [first, otherRun, subagent]) {
    const result = await messaging.send({ sender: { sessionId, conversationId: `${sessionId}-conversation`, toolUseId: "send", hop: 0 }, target: "session", to: recipient, text: "The id is a string." })
    expect(result.status).not.toBe("refused")
  }
  const read = (await readUnreadMessages(reader, recipient)).map(({ producer }) => producer?.kind === "session" ? [producer.sessionId, producer.envelope.relation, producer.envelope.sameWorkflowRun] : [])
  expect(read).toEqual([[first, "sibling", true], [otherRun, "sibling", undefined], [subagent, "sibling", undefined]])
})
