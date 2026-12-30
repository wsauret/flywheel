import { describe, expect, test } from "bun:test"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { contentEvidence } from "../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { recordChildWorkflowStop } from "../../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { testSessionDetailProjection } from "../../../../helpers/session-detail-projection.js"
import { workflowParentBinding } from "../../../../helpers/workflow-parent.js"
import { advanceTestWorkflow, publishTestWorkflow, startTestWorkflowMember } from "../../session/_session-manager-fixtures.js"
import { workflowEntry } from "../_frontend-projection-fixtures.js"

describe("controls of a workflow agent whose run stopped", () => {
  const tmp = temporaryDirectories()
  const CALL = "workflow-call"

  /** A started agent that a person interrupted, as a stop of the service
   *  leaves it: its session is inactive and its interrupt is recorded. */
  async function interruptedAgent() {
    const projectRoot = tmp("fw-agent-controls-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
    const launchedFrom = await workflowParentBinding(manager, { workflowDefinitionId: "fixture-workflow", toolUseId: CALL })
    const input = contentEvidence("{}")
    await writer.append(prepareSessionFactAppend(launchedFrom.parentSessionId, {
      type: "tool.input.completed", version: 2, actor: "agent",
      payload: {
        toolUseId: CALL, providerCallId: CALL, providerToolName: "workflow", toolName: "workflow", input: {},
        inputBytes: input.bytes, inputSha256: input.sha256, inputPreview: input.preview,
        executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request",
      },
    }))
    const workflowId = await publishTestWorkflow(manager, { launchedFrom })
    const sessionId = await startTestWorkflowMember(manager, store, workflowId)
    const session = await manager.read(sessionId)
    if (session?.kind !== "workflow-agent") throw new Error("Missing member")
    const tree = await tryOpenConversationTree({ conversationId: session.conversationId, sessionId, store: reader, writer })
    if (!tree) throw new Error("Missing member conversation")
    const end = interruptedTurnEnd("person")
    await tree.appendMessage({ kind: "user", content: "Do the work.", origin: "system" })
    await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(end.pausedBy, false), origin: "system" }, turnEndEntryId(end, "cut"))
    tree.dispose()
    await manager.updateLifecycleState(sessionId, "inactive")
    const commit = (event: Parameters<typeof advanceTestWorkflow>[3]) => advanceTestWorkflow(manager, store, workflowId, event)
    return {
      store, commit, attemptId: session.workflowMembership.attemptId, conversationId: session.conversationId,
      cancel: () => recordChildWorkflowStop({ reader, projectionReader: reader, writer, parentSessionId: launchedFrom.parentSessionId, toolUseId: CALL, childSessionId: workflowId, workflowDefinitionId: "fixture-workflow", stoppedBy: "person" }),
      /** The row's actions without a runner and with an idle one. */
      async actions() {
        const rows = []
        for (const live of [false, true]) {
          const history = testSessionDetailProjection({
            projectRoot, reader, projectionReader: reader, manager,
            sessionStore: { get: () => live ? workflowEntry({ conversationId: session.conversationId }) : undefined },
          })
          try {
            rows.push((await history.sessionDetail(sessionId)).view?.row.admittedActions)
          } finally {
            await history.dispose()
          }
        }
        return rows
      },
    }
  }

  const RESUMABLE = ["session.send", "chat.resume", "session.delete"] as const
  const READ_ONLY = ["session.delete"] as const

  test("an agent that a person interrupted keeps its message box and Resume after the stop of the service returned its attempt to pending (PI-INTERACTION-044)", async () => {
    const agent = await interruptedAgent()
    try {
      await agent.commit({ type: "ABORT", reason: "The service stopped" })
      expect(await agent.actions()).toEqual([RESUMABLE, RESUMABLE])
    } finally {
      agent.store.close()
    }
  })

  test.each(["before", "after"] as const)("a Cancel %s the attempt returned to pending ends the Resume of an interrupted agent (PI-INTERACTION-115)", async (when) => {
    const agent = await interruptedAgent()
    try {
      if (when === "after") await agent.commit({ type: "ABORT", reason: "The service stopped" })
      expect(await agent.cancel()).toBe(true)
      expect(await agent.actions()).toEqual([READ_ONLY, READ_ONLY])
    } finally {
      agent.store.close()
    }
  })

  test("a reopened attempt that has not started offers no Resume in the session of the attempt before it", async () => {
    const agent = await interruptedAgent()
    try {
      await agent.commit({ type: "ATTEMPT_FAILED", failure: { attemptId: agent.attemptId, kind: "fatal", reason: "provider failed", conversationId: agent.conversationId } })
      expect(await agent.actions()).toEqual([READ_ONLY, READ_ONLY])
      await agent.commit({ type: "RESUME", readers: {} })
      await agent.commit({ type: "ABORT", reason: "The service stopped" })
      expect(await agent.actions()).toEqual([READ_ONLY, READ_ONLY])
    } finally {
      agent.store.close()
    }
  })

  test("an agent of a completed run offers no Resume", async () => {
    const agent = await interruptedAgent()
    try {
      await agent.commit({ type: "ATTEMPT_SUCCEEDED", outcome: { attemptId: agent.attemptId, conversationId: agent.conversationId, handoff: { summary: "Done." }, reassessment: null } })
      expect(await agent.actions()).toEqual([READ_ONLY, READ_ONLY])
    } finally {
      agent.store.close()
    }
  })
})