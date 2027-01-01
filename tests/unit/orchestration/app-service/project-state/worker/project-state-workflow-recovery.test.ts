import { afterEach, expect, spyOn, test } from "bun:test"
import { openProjectState, recoverProject } from "../../../../../helpers/project-recovery.js"
import { putCapacityWait, readCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { isHostedWorkflow, putHostedWorkflow } from "../../../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { readOwedWork } from "../../../../../../src/orchestration/session/control/owed-work.js"
import { readChildSessionRunEvidence } from "../../../../../../src/orchestration/session/control/messaging/child-session-run-evidence.js"
import { readChatTurnEnd } from "../../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { createConversationTreeWriter } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"
import { closeFixtures } from "./_project-state-recovery-fixture.js"
import { cutChat, laneFixture, launchSubagent, serveRecovery } from "./_project-state-recovery-lane-fixture.js"
import { enqueue } from "../../_project-state-worker-fixture.js"
import { workflowRunReader } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"

afterEach(closeFixtures)

test("generation recovery keeps the open child run and hosted workflows that can continue", async () => {
  const state = laneFixture()
  const { reader, store, manager, directories } = state
  const parent = await cutChat(state, "parent")
  const child = await launchSubagent(state, parent, "child", "is cut")
  const childTree = await tryOpenConversationTree({ ...child, store: reader, writer: store })
  if (!childTree) throw new Error("missing child tree")
  try {
    await childTree.appendMessage({ kind: "user", content: "Review these changes.", origin: "human" })
  } finally { childTree.dispose() }
  for (const id of ["between-attempts", "interrupted", "running", "selected-member", "capacity", "member-paused"]) {
    await publishTestWorkflow(manager, { id, launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId: `${id}-call` } })
    await putHostedWorkflow(store, id)
  }
  let attemptId: string | undefined
  let capacityMember: string | undefined
  for (const id of ["running", "selected-member", "capacity", "member-paused"]) {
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
      if (id === "member-paused") await createConversationTreeWriter({ tree }).commitTurnEnd("person")
      if (id === "capacity") {
        capacityMember = sessionId
        await putCapacityWait(store, { sessionId, continuesAt: 12_345 })
      }
    } finally { tree.dispose() }
  }
  await store.append({
    aggregateId: "workflow:interrupted", sessionId: "interrupted", type: "workflow.run.cut.updated", version: 1, actor: "flywheel",
    timestamp: Date.now(), payload: { cut: { by: "agent", timestamp: Date.now() } },
  })
  const { gate, claim, sessions } = openProjectState({ directories, reader, writer: store })
  store.writerLane.admitWritesThrough(gate.admission)
  const service = serveRecovery(state, gate, async () => { gate.owe((await claim(true)).owed) })
  const generation = { projectId: "workflow-generation", generation: 1 }
  try {
    expect(await enqueue(service, "execution", { kind: "generation.admit", ...generation })).toEqual({ kind: "ok" })
    expect(await enqueue(service, "execution", { kind: "generation.close", ...generation })).toEqual({ kind: "ok" })
    expect(await enqueue(service, "execution", { kind: "generation.recover", ...generation })).toEqual({ kind: "ok" })
    await gate.settle(gate.owed())
  } finally { await service.close() }

  expect(await readChildSessionRunEvidence(reader, child.sessionId)).toEqual({ run: { status: "created" }, agent: { persona: "Explorer", model: "test/model" } })
  expect(await readOwedWork(reader, child.sessionId)).toEqual({ kind: "subagent", sessionId: child.sessionId, conversationId: child.conversationId })
  for (const id of ["between-attempts", "running", "selected-member"]) {
    expect(await readOwedWork(reader, id)).toEqual({ kind: "workflow", workflowId: id })
  }
  for (const id of ["interrupted", "capacity", "member-paused"]) {
    expect(await readOwedWork(reader, id)).toBeUndefined()
    expect(await isHostedWorkflow(reader, id)).toBe(false)
  }
  if (!attemptId || !capacityMember) throw new Error("missing workflow members")
  expect(await readCapacityWait(reader, capacityMember)).toEqual({ sessionId: capacityMember, continuesAt: 12_345 })

  expect(await sessions.request({ kind: "session.interrupt-owed", id: "between-attempts" })).toMatchObject({ value: true })
  expect(await workflowRunReader(reader).readCut("between-attempts")).toMatchObject({ by: "person" })
  expect(await isHostedWorkflow(reader, "between-attempts")).toBe(false)
  expect(await sessions.request({ kind: "session.interrupt-owed", id: "selected-member", attemptIds: [attemptId] })).toMatchObject({ value: true })
  expect(await workflowRunReader(reader).readCut("selected-member")).toBeNull()
  expect(await readChatTurnEnd(reader, "selected-member-conversation")).toMatchObject({ end: { reason: "paused", pausedBy: "person" } })
  expect(await sessions.request({ kind: "session.interrupt-owed", id: "running", attemptIds: ["replaced-attempt"] })).toMatchObject({ value: false })

  expect(await sessions.request({ kind: "session.close-owed", id: parent.sessionId })).toEqual({ kind: "session.close-owed.result" })
  expect(await readOwedWork(reader, child.sessionId)).toBeUndefined()
  expect(await readOwedWork(reader, "running")).toEqual({ kind: "workflow", workflowId: "running" })
})

test.each(["workflow", "chat", "unknown"] as const)("startup converts a v0.1.7 replacement row for a %s target", async (scenario) => {
  const state = laneFixture()
  const { reader, store, manager, directories } = state
  const parent = await cutChat(state, "legacy parent")
  const toolUseId = "launch"
  const workflowId = manager.allocateId()
  await publishTestWorkflow(manager, { id: workflowId, launchedFrom: { parentSessionId: parent.sessionId, conversationId: parent.conversationId, toolUseId } })
  const kind = "session.planned_continuation"
  const target = { kind: "workflow", workflowId }
  const rowOwner = scenario === "workflow" ? workflowId : parent.sessionId
  await manager.updateLifecycleState(parent.sessionId, "inactive")
  const legacy = {
    version: 3, handoffId: "update",
    target: scenario === "workflow" ? target : { kind: "chat", sessionId: rowOwner },
    ...(scenario === "workflow" ? {} : {
      operations: [{
        kind: scenario === "chat" ? "workflow.launch" : "future.operation",
        key: "operation", ownerSessionId: rowOwner, bindingId: toolUseId, target,
      }],
    }),
  }
  await store.putInFlight(rowOwner, kind, rowOwner, legacy)

  using warn = spyOn(Log.create({ service: "continuation-row-conversion" }), "warn").mockImplementation(() => {})
  const result = await recoverProject({ directories, reader, writer: store }, true)
  expect(result.degraded).toEqual([])

  const hosted = scenario === "workflow"
  if (scenario === "chat") expect((await manager.read(rowOwner))?.lifecycleState).toBe("active")
  expect(result.sessionIds.includes(workflowId)).toBe(hosted)
  expect(await isHostedWorkflow(reader, workflowId)).toBe(hosted)
  expect(await readOwedWork(reader, workflowId)).toEqual(hosted ? { kind: "workflow", workflowId } : undefined)
  const rows = await reader.readInFlight(rowOwner, kind)
  if (scenario === "unknown") {
    expect(rows.map(({ payload }) => payload)).toEqual([legacy])
    expect(warn).toHaveBeenCalledTimes(1)
  } else {
    expect(rows).toEqual([])
  }
})
