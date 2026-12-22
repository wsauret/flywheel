import { afterEach, expect, test } from "bun:test"
import { encodeHolderText, processHolders } from "../../../../../../src/infra/process/process-holder.js"
import { openProjectState } from "../../../../../helpers/project-recovery.js"
import { authorizePlannedSessionContinuation, plannedContinuationWork } from "../../../../../../src/orchestration/session/control/planned-session-continuation.js"
import { readPlannedSessionContinuationAsync } from "../../../../../../src/orchestration/session/conversation/tree/planned-continuation-cell.js"
import { readChildSessionRunEvidence } from "../../../../../../src/orchestration/session/control/child-session-run-evidence.js"
import { readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { turnEndEntryId } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { claimWorkflowOwner } from "../../../../../../src/orchestration/session/pid-lock.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"
import { closeFixtures } from "./_project-state-recovery-fixture.js"
import { cutChat, laneFixture, launchSubagent, serveRecovery } from "./_project-state-recovery-lane-fixture.js"
import { decodeProjectStateRequest, encodeProjectStateRequest } from "../../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { enqueue } from "../../_project-state-worker-fixture.js"
import { workflowRunReader } from "../../../../../../src/orchestration/module-contract/module-catalog.js"

afterEach(closeFixtures)

test("the generation cut keeps the open child run and the workflow between attempts, but not a workflow its parent interrupted", async () => {
  const state = laneFixture()
  const { reader, store, manager, directories } = state
  const parent = await cutChat(state, "parent")
  const child = await launchSubagent(state, parent, "child", "is cut")
  for (const id of ["between-attempts", "selected-between-attempts", "interrupted", "running", "selected-member", "capacity", "agent-paused"]) {
    await publishTestWorkflow(manager, { id, launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId: `${id}-call` } })
    claimWorkflowOwner(directories.projectRoot, id)
  }
  let attemptId: string | undefined
  for (const id of ["running", "selected-member", "capacity", "agent-paused"]) {
    const sessionId = await startTestWorkflowMember(manager, store, id)
    if (id === "selected-member") {
      const member = await manager.read(sessionId)
      if (member?.kind !== "workflow-agent" || member.workflowMembership.kind !== "attempt") throw new Error("missing selected attempt")
      attemptId = member.workflowMembership.attemptId
    }
    const tree = await tryOpenConversationTree({ sessionId, conversationId: `${id}-conversation`, store: reader, writer: store })
    if (!tree) throw new Error("missing workflow member tree")
    try {
      await tree.appendMessage({ kind: "user", content: "Prepare the report.", origin: "system" })
      if (id === "agent-paused") await tree.appendMessage({ kind: "user", origin: "system", content: "Interrupted." }, turnEndEntryId({ reason: "paused", pausedBy: "person" }, "pause"))
      if (id === "capacity") await authorizePlannedSessionContinuation({ reader, writer: store, continuation: { target: { kind: "workflow-agent", sessionId }, continuesAt: 12345 } })
    } finally { tree.dispose() }
  }
  await store.append({
    aggregateId: "workflow:interrupted", sessionId: "interrupted", type: "workflow.run.cut.updated", version: 1, actor: "flywheel",
    timestamp: Date.now(), payload: { cut: { by: "agent", timestamp: Date.now() } },
  })
  const { gate, recoverClosedGeneration, projectionReader, sessions } = openProjectState({ directories, reader, writer: store })
  store.writerLane.admitWritesThrough(gate.admission)
  const service = serveRecovery(state, gate, recoverClosedGeneration)
  const generation = { projectId: "workflow-generation", generation: 1 }
  try {
    await enqueue(service, "execution", { kind: "generation.admit", ...generation })
    await enqueue(service, "execution", { kind: "generation.close", ...generation })
    if (!attemptId) throw new Error("missing selected attempt")
    const request = decodeProjectStateRequest(encodeProjectStateRequest({
      id: 1, lane: "execution", operation: {
        kind: "generation.recover", ...generation,
        recovery: { handoffId: "executor", ownerStamps: [encodeHolderText(process.pid, processHolders.own())] },
        workflowInterrupts: [
          { workflowId: "selected-between-attempts", by: "person" },
          { workflowId: "selected-member", by: "agent", attemptIds: [attemptId] },
          { workflowId: "running", by: "person", attemptIds: ["replaced-attempt"] },
        ],
      },
    }))
    if (!request) throw new Error("generation recovery request did not decode")
    expect(await enqueue(service, request.lane, request.operation)).toEqual({ kind: "ok", recoveryOwed: true })
    expect(await workflowRunReader(reader).readCut("selected-between-attempts")).toMatchObject({ by: "person" })
    expect(await workflowRunReader(reader).readCut("selected-member")).toBeNull()
    expect(await readChatTurnEnd(reader, "selected-member-conversation")).toMatchObject({ end: { reason: "paused", pausedBy: "agent" } })
  } finally { await service.close() }
  await gate.settle(gate.owed())
  expect(await readChildSessionRunEvidence(reader, child.sessionId)).toMatchObject({ run: { status: "created" }, continuationAuthorized: true })
  expect(await readPlannedSessionContinuationAsync(reader, child.sessionId)).toMatchObject({ handoffId: "executor", runId: "child-run" })
  expect(await readPlannedSessionContinuationAsync(reader, "between-attempts")).toMatchObject({ handoffId: "executor", target: { kind: "workflow", workflowId: "between-attempts" } })
  expect(await readPlannedSessionContinuationAsync(reader, "interrupted")).toBeNull()
  expect(await readPlannedSessionContinuationAsync(reader, "selected-between-attempts")).toBeNull()
  expect(await readPlannedSessionContinuationAsync(reader, "agent-paused")).toBeNull()
  expect(await readPlannedSessionContinuationAsync(reader, "capacity")).toBeNull()
  expect(await plannedContinuationWork({ reader, projectionReader, manager }, "running")).toMatchObject({ conversationId: "running-conversation" })
  expect(await sessions.request({ kind: "session.interrupt-owed", id: parent.sessionId, by: "close" })).toMatchObject({ value: true })
  expect(await readPlannedSessionContinuationAsync(reader, child.sessionId)).toBeNull()
  expect(await readPlannedSessionContinuationAsync(reader, "running")).toMatchObject({ handoffId: "executor" })
})
