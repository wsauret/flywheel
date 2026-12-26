import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { contentEvidence } from "../../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { readEndedAgent } from "../../../../../../src/orchestration/modules/cloud-agents/agents/ended-agents.js"
import { buildSubagentCompleted, buildSubagentPaused } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { recordChildWorkflowStop } from "../../../../../../src/orchestration/session/control/children/child-workflow-result.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import type { SupervisorTestContext } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { CHILD, CHILD_RUN, cutWorkflow, runningChild, STEP_CONVERSATION, WORKFLOW, withProject } from "../../../app-service/_session-recovery-fixture.js"

/** Which agents a new runtime treats as ended. One that it takes for ended too early loses its machine, and one that it
 *  misses keeps a machine that nobody uses. */

const PARENT = { sessionId: "parent", conversationId: "parent-conversation" }
const read = async (ctx: SupervisorTestContext, sessionId: string) => (await readEndedAgent(asAsyncEventReadSurface(ctx.store), sessionId))?.parent

describe("a subagent", () => {
  test.each([
    ["runs still", undefined, undefined],
    ["was interrupted", buildSubagentPaused({ childRunId: CHILD_RUN, pausedBy: "person" }), undefined],
    ["completed", buildSubagentCompleted({ childRunId: CHILD_RUN, status: "completed", isError: false, content: "Done.", durationMs: 1 }), PARENT],
    ["failed", buildSubagentCompleted({ childRunId: CHILD_RUN, status: "failed", isError: true, content: "No.", durationMs: 1 }), PARENT],
  ])("that %s", async (_name, end, parent) => {
    await withProject(async (ctx, writer) => {
      await runningChild(ctx)
      if (end) await writer.append(prepareSessionFactAppend(CHILD, end))
      expect(await read(ctx, CHILD)).toEqual(parent)
    })
  })
})

describe("a workflow agent", () => {
  const agent = async (ctx: SupervisorTestContext, sessionId: string, conversationId: string): Promise<void> => {
    await ctx.store.append(buildSessionMetadataAppend(sessionId, buildSessionCreatedFact({
      kind: "workflow-agent", command: "workflow-agent", conversationId, label: "Implement", lifecycleState: "inactive", lastUpdated: "2026-01-01T00:00:00.000Z",
      launchedFrom: { parentSessionId: "parent", toolUseId: "launch" }, workflowMembership: { kind: "attempt", workflowId: WORKFLOW, attemptId: "step-1" },
    })))
  }

  test("goes on while its open workflow holds its attempt, and a replaced attempt ended", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer)
      await agent(ctx, "current", STEP_CONVERSATION)
      await agent(ctx, "replaced", "earlier-conversation")
      expect(await readEndedAgent(asAsyncEventReadSurface(ctx.store), "current")).toBeUndefined()
      expect(await read(ctx, "replaced")).toEqual(PARENT)
    })
  })

  test("ended with its canceled workflow, which no host settles after an exit", async () => {
    await withProject(async (ctx, writer) => {
      await ctx.manager.createChat({ id: PARENT.sessionId, conversationId: PARENT.conversationId })
      const input = { summary: "Implement" }
      const { bytes, sha256, preview } = contentEvidence(JSON.stringify(input))
      await writer.append(prepareSessionFactAppend(PARENT.sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
        toolUseId: "launch", providerCallId: "launch", providerToolName: "workflow", toolName: "workflow", input, inputBytes: bytes, inputSha256: sha256, inputPreview: preview,
        executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request",
      } }))
      await cutWorkflow(ctx, writer)
      await agent(ctx, "current", STEP_CONVERSATION)
      await recordChildWorkflowStop({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), workflowDefinitionId: "implement", writer, parentSessionId: PARENT.sessionId, toolUseId: "launch", childSessionId: WORKFLOW, stoppedBy: "person" })
      expect(await read(ctx, "current")).toEqual(PARENT)
    })
  })
})

test("a chat is no agent, and a deleted session ended without a parent to tell", async () => {
  await withProject(async (ctx) => {
    await ctx.manager.createChat({ id: "parent", conversationId: "parent-conversation" })
    const reader = asAsyncEventReadSurface(ctx.store)
    expect(await readEndedAgent(reader, "parent")).toBeUndefined()
    expect(await readEndedAgent(reader, "deleted")).toEqual({ name: "deleted" })
  })
})
