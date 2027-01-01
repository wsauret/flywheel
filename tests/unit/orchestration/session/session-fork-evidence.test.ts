import { Database } from "bun:sqlite"
import { afterEach, describe, expect, it } from "bun:test"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import type { AgentGroupBlock } from "../../../../src/infra/substrate/events/output-blocks"
import { buildMutationEvidence, buildMutationFileEvidence, readMutationEvidenceFiles } from "../../../../src/infra/substrate/file-mutations/mutation-evidence"
import { extractContent } from "../../../../src/infra/substrate/runtime-facts/tool-content"
import { asAsyncEventReadSurface, asAsyncEventWriter, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { planStoredAttachment } from "../../../../src/infra/substrate/stored-images"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache"
import { readSubagentParentRuns } from "../../../../src/orchestration/modules/subagents/history/subagent-history"
import { buildSubagentPrompted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { workflowCardLines } from "../../../../src/protocol/client/work/workflow/workflow-card"
import { createWorkflowSettingsReader } from "../../../../src/orchestration/modules/workflows/runs/run-record"
import { inspectAnsweredDecision } from "../../../../src/orchestration/session/agent-input/agent-input-decision"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { eraseDeletedSessions, eraseDeletedSessionsStep } from "../../../../src/orchestration/session/persistence/storage/deleted-session-erase"
import { createSessionToolSummaryReader } from "../../../../src/orchestration/session/runtime-facts/module-tool-history"
import { readToolExecution } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
import { recordSessionDuration } from "../../../../src/orchestration/session-store/duration"
import { childRunCreated } from "../../../helpers/subagent-runs"
import { buildContextInputSeededFact } from "../../../../src/workflows/context-bundle/context-facts"
import { buildWorkflowControlInitializedFact } from "../../../../src/workflows/control-facts/family"
import { queueFactsForState } from "../../../../src/workflows/view/view-diff"
import { pruneSupersededWorkflowViewFacts } from "../../../../src/workflows/view/view-store"
import { parseWorkflowSessionFact } from "../../../../src/workflows/vm/facts/session-facts"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold"
import { admissibleExecutionInput, prepareExecution } from "../../../../src/workflows/vm/transitions/attempt-transitions"
import { flattenWorkflowView } from "../../../../src/workflows/vm/view/view-flatten"
import { countStateRequests } from "../../../helpers/state-requests"
import { usageFact } from "../../../fixtures/session-summary-history"
import { wideBindings, wideControl } from "../../workflows/vm/_tree-fixtures"
import { advanceTestWorkflow, cleanupTmpRoot, makeDepsWithStore, makeTmpDir } from "./_session-manager-fixtures"

/** Records facts and messages in a chat, and reads the rows that a transcript of a chat shows. */
async function recordedChat() {
  const { deps, store } = makeDepsWithStore(makeTmpDir())
  const manager = createSessionManager(deps)
  const sourceSessionId = await manager.createChat({ name: "Source", initialState: "inactive" })
  const source = await manager.read(sourceSessionId)
  if (source?.kind !== "chat") throw new Error("expected chat")
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const record = async (type: string, version: number, payload: StoredFact["payload"], actor = "flywheel", sessionId = sourceSessionId) => {
    await writer.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now(), type, version, actor, payload })
  }
  const input = (toolUseId: string, toolName: string, toolInput: StoredFact["payload"], fields: StoredFact["payload"] = {}) => record("tool.input.completed", 2, {
    toolUseId, providerCallId: toolUseId, providerToolName: toolName, toolName, modelRequestId: "request", input: toolInput, inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
    executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, ...fields,
  }, "agent")
  const stage = async (nodes: Parameters<typeof store.stageSessionContentNodes>[1]) => { store.stageSessionContentNodes(sourceSessionId, nodes) }
  /** One exchange: the calls of an assistant message, and a short result of each. */
  const exchange = async (...calls: { id: string; name: string; input: StoredFact["payload"] }[]) => {
    const tree = new ConversationTree(await ConversationTreeStorage.open({ conversationId: source.conversationId, sessionId: sourceSessionId, store: { ...reader }, writer }))
    try {
      const outcome = await tree.appendMessages([
        { kind: "user", content: "go", origin: "human" },
        { kind: "assistant", content: calls.map((call) => ({ type: "tool_use" as const, ...call })) },
        ...calls.map(({ id }) => ({ kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: "done" }] })),
        { kind: "assistant", content: "finished" },
      ])
      if (outcome.kind !== "committed") throw outcome.cause
    } finally { tree.dispose() }
  }
  const rows = async (sessionId: string) => {
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const projection = new SessionTranscriptProjection({ sessionId, conversationId: session.conversationId, executionCwd: deps.projectRoot, store: reader })
    try {
      const history = await projection.read()
      if (!history) throw new Error("expected history")
      return await Promise.all(Array.from({ length: history.blockCount }, (_, index) => history.readBlock(index)))
    } finally { await projection.dispose() }
  }
  /** The cards of child runs that a client shows for `sessionId`, by call. A new reader over the store folds each from its facts. */
  const cards = async (sessionId: string, fresh = asAsyncEventReadSurface(store)) => {
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const cache = createTranscriptProjectionCache({ reader: fresh, projectionReader: fresh, sessionStore: { get: () => undefined }, projectRoot: deps.projectRoot })
    try {
      const view = cache.createSessionReader(sessionId, deps.projectRoot, "session")
      const history = await view.readConversation(session.conversationId)
      if (!history) throw new Error("expected history")
      const shown = await Promise.all(Array.from({ length: history.blockCount }, async (_, index) => view.projectBlock(await history.readBlock(index))))
      return new Map(shown.flatMap((block) => block.kind === "agentGroup" ? [[block.id, block] as const] : []))
    } finally { await cache.dispose() }
  }
  const remove = async (sessionId: string) => {
    const plan = await manager.admitDeletion(sessionId)
    for (const target of plan.targets) await manager.finalizeDeletionTarget(target)
  }
  /** Erases what the deleted sessions recorded, as the project does when it runs no work. */
  const erase = async () => {
    // The newest row of the store always stays, so a row of a living chat goes last.
    await record("tool.result.acknowledged", 1, { toolUseId: "after" }, "provider", await manager.createChat({ name: "Other" }))
    expect((await eraseDeletedSessions(deps, async (ids) => eraseDeletedSessionsStep(resolveEventStoreDbFile(deps.stateDir), ids, 1_000))).sessionsErased).toBeGreaterThan(0)
  }
  /** The ids of the calls that any fact of `sessionId` names. */
  const callsNamedIn = (sessionId: string) => new Set(store.read({ aggregateId: `session:${sessionId}` }).flatMap(({ payload }) => typeof payload.toolUseId === "string" ? [payload.toolUseId] : []))
  return { deps, store, manager, sourceSessionId, source, reader, writer, record, input, stage, exchange, rows, cards, remove, erase, callsNamedIn }
}

/** `cards` as they show once their runs are gone. */
const unlinked = (cards: ReadonlyMap<string, AgentGroupBlock>) => new Map([...cards].map(([id, { linkUri: _linkUri, ...card }]) => [id, card]))

afterEach(cleanupTmpRoot)

describe("the evidence that a fork copies", () => {
  it("shows every settled call and question as the source did, after the source is deleted, also in a fork of the fork", async () => {
    const chat = await recordedChat()
    const { manager, sourceSessionId, source, record, input, stage } = chat
    const evidence = await buildMutationEvidence([{ kind: "applied", file: (await buildMutationFileEvidence({
      mutationId: "edit", path: "/scratch/a.ts", before: { kind: "text", text: "one\n" }, after: { kind: "text", text: "two\n" },
    }, stage))! }], stage)
    // Larger than one append of the copy.
    const long = "line\n".repeat(250_000)
    const output = extractContent(long)
    if (output.kind === "inline") throw new Error("expected text over the inline limit")
    const image = planStoredAttachment({ marker: "[Image 1]", mediaType: "image/png", data: "iVBORw0KGgo=" })
    await stage(image.nodes)

    await input("failing", "bash", { command: "exit 3" })
    await chat.writer.append({ aggregateId: `session:${sourceSessionId}`, sessionId: sourceSessionId, timestamp: Date.now(), type: "tool.execution_output.recorded", version: 4, actor: "flywheel",
      payload: { toolUseId: "failing", output: output.reference }, contentRows: [output.row] })
    await record("tool.result.recorded", 3, { toolUseId: "failing", outcome: "ok", contentPreview: "no", details: { exitCode: 3, mutationEvidence: evidence } })
    await record("tool.validation.failed", 1, {
      toolUseId: "invalid", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, reason: "no path",
    })
    await input("script", "code", { input: "await tools.bash({ command: 'false' })" })
    await input("nested", "bash", { command: "false" }, { parentToolUseId: "script" })
    await record("tool.result.recorded", 3, { toolUseId: "nested", parentToolUseId: "script", outcome: "ok", content: "nested output", details: { exitCode: 1 } })
    await record("tool.result.recorded", 3, { toolUseId: "script", outcome: "ok" })
    await input("ask", "ask_user", { questions: [] })
    await record("agent_input.requested", 3, { interactionId: "ask", conversationId: source.conversationId, toolUseId: "ask",
      request: [{ question: "Launch?", image: { attachment: image.stored, width: 1, height: 1 }, choices: [{ kind: "option", choiceId: "yes", label: "Yes" }], multiSelect: false }],
      decision: { kind: "workflow_launch", source: { kind: "path", path: "/scratch/w.yaml", definitionSha256: "sha" }, question: "Launch?", approve: { choiceId: "yes", label: "Yes" }, reject: { choiceId: "no", label: "No" } },
    }, "agent")
    await record("agent_input.answered", 3, { interactionId: "ask", answers: { "Launch?": { kind: "choice", text: "Yes", selections: [{ choiceId: "yes" }] } } }, "user")
    await chat.exchange(
      { id: "failing", name: "bash", input: { command: "exit 3" } }, { id: "invalid", name: "read", input: {} },
      { id: "script", name: "code", input: { input: "await tools.bash({ command: 'false' })" } }, { id: "ask", name: "ask_user", input: { questions: [] } },
    )
    const opening = (await chat.rows(sourceSessionId))[0]
    if (opening?.kind !== "userMessage") throw new Error("expected the opening message")
    await record("tool.runtime_invocation.recorded", 3, { toolUseId: "adopted", parentConversationId: source.conversationId, parentEntryId: opening.id, initiator: "migration",
      operation: { kind: "adoption", workflowSessionId: "workflow", workflowDefinitionId: "definition", summary: "Adopted" } })
    await record("tool.result.recorded", 3, { toolUseId: "adopted", outcome: "ok", contentPreview: "done" })

    const shown = await chat.rows(sourceSessionId)
    expect(shown).toContainEqual(expect.objectContaining({ kind: "tool", exitCode: 3, content: long, mutationEvidence: expect.objectContaining({ applied: 1 }) }))
    expect(JSON.stringify(shown)).toContain("nested output")
    expect(shown).toContainEqual(expect.objectContaining({ kind: "question", answers: expect.anything() }))
    expect(shown).toContainEqual(expect.objectContaining({ kind: "agentGroup", status: "completed" }))

    const forkId = await manager.forkChat(sourceSessionId)
    await chat.remove(sourceSessionId)
    expect(await chat.rows(forkId)).toEqual(shown)
    const secondId = await manager.forkChat(forkId)
    await chat.remove(forkId)
    expect(await chat.rows(secondId)).toEqual(shown)

    const files = await readMutationEvidenceFiles(evidence, 0, 1, (sha256) => chat.reader.readSessionContentNode!(secondId, sha256))
    if (files.kind !== "available" || files.files[0]?.kind !== "applied" || files.files[0].file.patch.kind !== "retained") throw new Error("expected the diff")
    expect(await chat.reader.readSessionContentText!(secondId, files.files[0].file.patch.reference)).toContain("+two")
    expect(await chat.reader.readSessionContentText!(secondId, image.stored.content)).toBe("iVBORw0KGgo=")
    // The answer stays readable, but the approval that it gave belongs to the source.
    expect(await inspectAnsweredDecision({ store: chat.reader, sessionId: secondId, interactionId: "ask", verify: () => undefined })).toEqual({ kind: "refused", reason: { kind: "no-decision" } })
  })

  it("leaves out calls and questions that did not settle, running commands, what their scripts did, and a fact that does not read", async () => {
    const chat = await recordedChat()
    const { record, input } = chat
    const command = (toolUseId: string, fields: StoredFact["payload"] = {}) => record("tool.background_command.recorded", 1, { toolUseId, processId: `process-${toolUseId}`, description: "sleep", startedAtMs: 100, state: "running", ...fields })
    const settled = (toolUseId: string, fields: StoredFact["payload"] = {}) => record("tool.result.recorded", 3, { toolUseId, outcome: "ok", ...fields })
    await input("ended", "bash", { command: "sleep 1" })
    await command("ended")
    await settled("ended")
    await command("ended", { state: "settled", status: "failed", exitCode: 4, settledAtMs: 150 })
    await input("running", "bash", { command: "sleep 9" })
    await command("running")
    await settled("running")
    await input("unsettled", "read", { path: "a.ts" })
    await input("open-script", "code", { input: "" })
    await input("in-open-script", "read", { path: "a.ts" }, { parentToolUseId: "open-script" })
    await settled("in-open-script", { parentToolUseId: "open-script" })
    await record("agent_input.requested", 3, { interactionId: "waiting", conversationId: chat.source.conversationId, toolUseId: "waiting", request: [{ question: "Still?", choices: [], multiSelect: false }] }, "agent")
    await record("tool.result.recorded", 3, { toolUseId: "damaged" })
    await chat.exchange(...["ended", "running", "unsettled", "damaged"].map((id) => ({ id, name: "bash", input: { command: "sleep" } })), { id: "open-script", name: "code", input: { input: "" } }, { id: "waiting", name: "ask_user", input: {} })
    // A call that the copied branch does not hold, as one of a turn that is not saved yet.
    await input("elsewhere", "read", { path: "a.ts" })
    await settled("elsewhere")

    const forkId = await chat.manager.forkChat(chat.sourceSessionId)

    expect(chat.callsNamedIn(forkId)).toEqual(new Set(["ended"]))
    expect(await chat.rows(forkId)).toContainEqual(expect.objectContaining({ id: "ended", endedAt: 150 }))
  })

  it.each([
    { name: "a corrected workflow result as corrected", resumed: false, outcome: "cancelled" },
    { name: "nothing of a workflow call that waits again", resumed: true, outcome: undefined },
  ])("copies $name", async ({ resumed, outcome }) => {
    const chat = await recordedChat()
    const launch = { source: { kind: "path", path: "test.workflow.yaml" }, description: "task" }
    await chat.input("launch", "workflow", launch, { executionMode: "background", traceKind: "subagent", childHasOwnViewport: true })
    await chat.record("tool.result.recorded", 3, { toolUseId: "launch", outcome: "error", contentPreview: "failed", contentTruncated: true })
    const latest = (type: string) => chat.store.read({ aggregateId: `session:${chat.sourceSessionId}`, types: [type] }).at(-1)!.id
    await chat.record("workflow.tool_result.corrected", 1, { toolUseId: "launch", childSessionId: "run", workflowDefinitionId: "test", description: "task",
      priorResultEventId: latest("tool.result.recorded"), outcome: "cancelled", bytes: 8, sha256: "sha", preview: "canceled" })
    if (resumed) await chat.record("workflow.tool_result.resumed", 1, { toolUseId: "launch", childSessionId: "run", resultEventId: latest("workflow.tool_result.corrected"), by: "person" })
    await chat.exchange({ id: "launch", name: "workflow", input: launch })

    const forkId = await chat.manager.forkChat(chat.sourceSessionId)

    const call = await readToolExecution(chat.reader, forkId, "launch")
    expect(call?.resultOutcome).toBe(outcome)
    if (outcome) expect(call).toEqual({ ...(await readToolExecution(chat.reader, chat.sourceSessionId, "launch"))!, callEventId: call!.callEventId, resultEventId: call!.resultEventId, modelRequestId: "request" })
  })
})

describe("the subagent cards of a fork", () => {
  /** A chat that dispatched one child per call, each named after its call. */
  async function dispatchingChat() {
    const chat = await recordedChat()
    const { sourceSessionId, writer } = chat
    const work = (child: string, type: string, version: number, payload: StoredFact["payload"], actor = "flywheel") => chat.record(type, version, payload, actor, child)
    const run = (child: string, childRunId = child) => prepareSessionFactAppend(child, childRunCreated({
      childSessionId: child, childRunId, parentSessionId: sourceSessionId, parentConversationId: chat.source.conversationId, parentToolCallId: child, description: `Goal of ${child}`,
    }))
    const start = (child: string, childRunId: string) => writer.append(run(child, childRunId))
    const operate = (child: string, toolUseId: string) => work(child, "tool.input.completed", 2, {
      toolUseId, providerCallId: toolUseId, providerToolName: "read", toolName: "read", modelRequestId: "request", input: { path: "a" }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
    }, "agent")
    /** Settles the run `childRunId`, and records the active time of its whole session, which is not the time of the run. */
    const settle = async (child: string, status: "completed" | "partial" | "failed", activeMs: number, childRunId = child) => {
      const result = JSON.stringify({ summary: `Handoff of ${childRunId}.` })
      await work(child, "subagent.completed", 6, { childRunId, status, isError: status === "failed", durationMs: 25, totalTokens: 30, toolUses: 5, result, resultBytes: result.length, resultSha256: "sha", resultPreview: result, publications: [] })
      await recordSessionDuration(chat.reader, writer, child, activeMs)
    }
    const dispatch = async (child: string, fields: StoredFact["payload"] = {}) => {
      await chat.input(child, "subagent", { persona: "explorer", description: `Goal of ${child}` }, fields)
      await chat.manager.publishSubagent({
        id: child, conversationId: `${child}-conversation`, description: `Goal of ${child}`, initialRoles: {}, assignment: "Go", runBinding: run(child),
        launchedFrom: { parentSessionId: sourceSessionId, conversationId: chat.source.conversationId, toolUseId: child },
        promptFact: prepareSessionFactAppend(child, buildSubagentPrompted({ childRunId: child, prompt: "Go", task: "Go", toolNames: ["read"] })),
      })
      await operate(child, `${child}-read`)
    }
    /** The parent's Resume of a settled child, which starts the run `childRunId`. */
    const resume = async (child: string, childRunId: string) => {
      await chat.input(`resume-${child}`, "process", { action: "resume", process_id: child })
      await start(child, childRunId)
      await chat.record("tool.result.recorded", 3, { toolUseId: `resume-${child}`, outcome: "ok", contentPreview: JSON.stringify({ id: childRunId }) })
    }
    const answer = (child: string) => chat.record("tool.result.recorded", 3, { toolUseId: child, outcome: "ok" })
    const save = (...children: string[]) => chat.exchange(...children.map((id) => ({ id, name: "subagent", input: { persona: "explorer", description: `Goal of ${id}` } })))
    return { ...chat, work, start, operate, settle, dispatch, resume, answer, save }
  }

  it("state what the source showed at the fork point, also in a fork of the fork, whatever the source's agents do later", async () => {
    const chat = await dispatchingChat()
    const { manager, sourceSessionId, cards } = chat
    for (const [child, status] of [["done", "completed"], ["cut", "partial"], ["lost", "failed"]] as const) {
      await chat.dispatch(child)
      await chat.settle(child, status, 9_000)
      await chat.answer(child)
    }
    await chat.dispatch("running")
    await recordSessionDuration(chat.reader, chat.writer, "running", 2_000)
    // The turn that runs at the fork point has no time record yet.
    const requestedAt = Date.now() - 60_000
    await chat.writer.append({ aggregateId: "session:running", sessionId: "running", timestamp: requestedAt, type: "model.requested", version: 1, actor: "flywheel", payload: {} })
    await chat.dispatch("paused")
    await chat.work("paused", "subagent.paused", 1, { childRunId: "paused", pausedBy: "person" })
    await recordSessionDuration(chat.reader, chat.writer, "paused", 4_000)
    await chat.save("done", "cut", "lost", "running", "paused")
    const shown = await cards(sourceSessionId)
    expect(shown.get("done")).toMatchObject({ status: "completed", summary: "Handoff of done", model: "test-model", totalToolCount: 1, totalTokens: 30, duration: 9_000, linkUri: "flywheel://session/done" })

    const forkId = await manager.forkChat(sourceSessionId)
    const copied = await cards(forkId)
    for (const child of ["done", "cut", "lost"]) expect(copied.get(child)).toEqual({ ...shown.get(child)!, copied: true })
    const forkedAt = chat.store.read({ aggregateId: `session:${forkId}`, types: ["session.forked"] })[0]!.timestamp
    // Neither call had settled, so the fork shows the work until the fork point and nothing live.
    for (const [child, duration] of [["running", 2_000 + forkedAt - requestedAt], ["paused", 4_000]] as const) {
      expect(copied.get(child)).toMatchObject({ status: "interrupted", model: "test-model", totalToolCount: 1, duration, linkUri: `flywheel://session/${child}`, children: [] })
      expect(copied.get(child)).not.toHaveProperty("pausedBy")
    }

    // The source resumes the partial child in a new run, and the other two end.
    await chat.start("cut", "cut-again")
    await chat.operate("cut", "cut-again-read")
    await chat.settle("cut", "completed", 60_000, "cut-again")
    await chat.work("paused", "subagent.resumed", 2, { childRunId: "paused", authorizationId: "resume", continuation: 1 })
    for (const child of ["running", "paused"]) {
      await chat.operate(child, `${child}-late`)
      await chat.settle(child, "completed", 70_000)
      await chat.answer(child)
    }
    expect((await cards(sourceSessionId)).get("cut")).toMatchObject({ status: "completed", summary: "Handoff of cut-again", duration: 60_000 })
    expect(await cards(forkId)).toEqual(copied)

    const secondId = await manager.forkChat(forkId)
    expect(await cards(secondId)).toEqual(copied)
    // What supervises a chat's children, such as its completion sweep, finds none in a fork.
    for (const id of [forkId, secondId]) expect((await readSubagentParentRuns(chat.reader, id)).callCount()).toBe(0)
  })

  it("keeps plain results of resumed children and cuts the one still running", async () => {
    const chat = await dispatchingChat()
    for (const child of ["done", "running"]) {
      await chat.dispatch(child)
      const result = "First part done."
      await chat.work(child, "subagent.completed", 6, { childRunId: child, status: "partial", isError: false, durationMs: 1500, result, resultBytes: result.length, resultSha256: "sha", resultPreview: result, publications: [] })
      await chat.answer(child)
      await chat.resume(child, child + "-again")
      if (child === "done") await chat.work(child, "subagent.completed", 6, { childRunId: "done-again", status: "completed", isError: false, durationMs: 3500, result: "done", resultBytes: 4, resultSha256: "sha", resultPreview: "done", publications: [] })
      await chat.exchange(
        { id: child, name: "subagent", input: { persona: "explorer", description: "Goal of " + child } },
        { id: "resume-" + child, name: "process", input: { action: "resume", process_id: child } },
      )
    }
    const copied = await chat.cards(await chat.manager.forkChat(chat.sourceSessionId))
    expect(copied.get("resume-done")).toMatchObject({ copied: true, status: "completed", duration: 5000 })
    expect(copied.get("resume-running")).toMatchObject({ copied: true, status: "interrupted" })
  })

  it("keep the rows of an agent that the source resumed, and the card of an agent that a script started", async () => {
    const chat = await dispatchingChat()
    await chat.dispatch("cut")
    await chat.settle("cut", "partial", 9_000)
    await chat.answer("cut")
    await chat.resume("cut", "cut-again")
    await chat.operate("cut", "cut-again-read")
    await chat.settle("cut", "completed", 60_000, "cut-again")
    // The Resume of an interrupted agent continues the same run.
    await chat.dispatch("held")
    await chat.work("held", "subagent.paused", 1, { childRunId: "held", pausedBy: "agent" })
    await chat.answer("held")
    await chat.input("resume-held", "process", { action: "resume", process_id: "held" })
    await chat.work("held", "subagent.resumed", 2, { childRunId: "held", authorizationId: "explicit:resume-held", continuation: 1 })
    await chat.record("tool.result.recorded", 3, { toolUseId: "resume-held", outcome: "ok", contentPreview: JSON.stringify({ id: "held" }) })
    await chat.settle("held", "completed", 80_000)
    await chat.input("script", "code", { input: "await agent({})" })
    await chat.dispatch("scripted", { parentToolUseId: "script" })
    await chat.settle("scripted", "completed", 7_000)
    await chat.record("tool.result.recorded", 3, { toolUseId: "scripted", parentToolUseId: "script", outcome: "ok" })
    await chat.record("tool.result.recorded", 3, { toolUseId: "script", outcome: "ok" })
    await chat.exchange(
      { id: "cut", name: "subagent", input: { persona: "explorer", description: "Goal of cut" } }, { id: "resume-cut", name: "process", input: { action: "resume", process_id: "cut" } },
      { id: "held", name: "subagent", input: { persona: "explorer", description: "Goal of held" } }, { id: "resume-held", name: "process", input: { action: "resume", process_id: "held" } },
      { id: "script", name: "code", input: { input: "await agent({})" } },
    )
    const shown = await chat.cards(chat.sourceSessionId)
    expect([...shown.keys()]).toEqual(["cut", "resume-cut", "held", "resume-held", "scripted"])
    expect(shown.get("cut")).toMatchObject({ status: "interrupted", interruption: "resumed" })
    expect(shown.get("held")).toMatchObject({ status: "interrupted", interruption: "resumed" })
    expect(shown.get("resume-held")).toMatchObject({ status: "completed", summary: "Handoff of held" })
    expect(shown.get("resume-cut")).toMatchObject({ status: "completed", summary: "Handoff of cut-again" })
    expect(shown.get("scripted")).toMatchObject({ status: "completed", summary: "Handoff of scripted", duration: 7_000 })

    const forkId = await chat.manager.forkChat(chat.sourceSessionId)
    const copied = await chat.cards(forkId)
    expect(copied).toEqual(new Map([...shown].map(([id, card]) => [id, { ...card, copied: true as const }])))
    const summaries = createSessionToolSummaryReader(chat.reader, forkId)
    expect((await summaries.replay()).summaries.get("scripted")).toMatchObject({ copied: true, status: "completed", summary: "Handoff of scripted", duration: 7_000 })
    summaries.dispose()
    expect(await chat.cards(await chat.manager.forkChat(forkId))).toEqual(copied)
  })

  it("leave out a card that does not read, and the fork still succeeds", async () => {
    const chat = await dispatchingChat()
    for (const child of ["done", "damaged"]) {
      await chat.dispatch(child)
      await chat.settle(child, "completed", 9_000)
      await chat.answer(child)
    }
    await chat.save("done", "damaged")
    using db = new Database(resolveEventStoreDbFile(chat.deps.stateDir))
    db.run("update event set payload = '{' where session_id = 'damaged' and type = 'tool.input.completed'")

    const cards = await chat.cards(await chat.manager.forkChat(chat.sourceSessionId))
    expect(cards.get("done")).toMatchObject({ copied: true, model: "test-model", summary: "Handoff of done" })
    expect(cards.get("damaged")).toMatchObject({ status: "completed", description: "Goal of damaged", totalToolCount: 0 })
    expect(cards.get("damaged")).not.toHaveProperty("copied")
  })

  it("lose only the link once the source is deleted and erased, also in a fork of the fork", async () => {
    const chat = await dispatchingChat()
    await chat.dispatch("done")
    await chat.settle("done", "completed", 9_000)
    await chat.answer("done")
    await chat.dispatch("running")
    await chat.save("done", "running")
    const forkId = await chat.manager.forkChat(chat.sourceSessionId)
    const copied = await chat.cards(forkId)
    expect(copied.get("done")).toMatchObject({ linkUri: "flywheel://session/done", model: "test-model", summary: "Handoff of done", duration: 9_000, totalTokens: 30 })
    const secondId = await chat.manager.forkChat(forkId)

    await chat.remove(chat.sourceSessionId)
    for (const id of [forkId, secondId]) expect(await chat.cards(id)).toEqual(unlinked(copied))
    await chat.erase()
    expect(chat.store.read({ aggregateId: "session:done" }).map(({ type }) => type)).toEqual(["session.deleted"])
    for (const id of [forkId, secondId, await chat.manager.forkChat(secondId)]) expect(await chat.cards(id)).toEqual(unlinked(copied))
  })

  it("read nothing of the source, and nothing of an agent but whether it exists", async () => {
    const chat = await dispatchingChat()
    for (const child of ["done", "running"]) await chat.dispatch(child)
    await chat.settle("done", "completed", 9_000)
    await chat.answer("done")
    await chat.save("done", "running")
    const forkId = await chat.manager.forkChat(chat.sourceSessionId)
    const counter = countStateRequests(chat.reader)
    const read = () => counter.take().filter(({ aggregateId, query }) => {
      const named = new Set([aggregateId, query?.sessionId, ...query?.aggregateIds ?? []].map((id) => id?.replace(/^\w+:/, "")))
      return [chat.sourceSessionId, "done", "running"].some((id) => named.has(id))
    }).map(({ aggregateId, query }) => [aggregateId, query?.types?.includes("session.deleted")] as const)
    const summaries = createSessionToolSummaryReader(counter.reader, forkId)
    const draw = async () => {
      const { summaries: held, changedToolUseIds, measure } = await summaries.replay()
      return { changed: [...changedToolUseIds], cards: await Promise.all([...held.values()].map((summary) => measure(summary))) }
    }
    const { cards } = await draw()
    expect(cards).toMatchObject([{ status: "completed" }, { status: "interrupted" }])
    expect(read()).toEqual([])
    await chat.operate("running", "later")
    await chat.settle("running", "completed", 70_000)
    expect(await draw()).toEqual({ changed: [], cards })
    // Nor does a later replay read the chat's own records again.
    expect(counter.take().filter(({ query }) => query?.types?.includes("tool.card.copied"))).toEqual([])
    summaries.dispose()

    await chat.cards(forkId, counter.reader)
    const existence = read()
    expect(new Set(existence.map(([aggregateId]) => aggregateId))).toEqual(new Set(["session:done", "session:running"]))
    expect(existence.every(([, asksExistence]) => asksExistence)).toBe(true)
  })
})

describe("the workflow cards of a fork", () => {
  const FIRST = "input-mapped:node:1:item:1:phase:1:attempt:1"
  const SECOND = "input-mapped:node:1:item:1:phase:2:attempt:1"
  /** The agent that still works once a run was launched. */
  const WORKING = "input-mapped:node:1:item:2:phase:1:attempt:1"

  /** A chat that launched one workflow per call, each named after its call. */
  async function launchingChat() {
    const chat = await recordedChat()
    const { manager, sourceSessionId, source, store, reader, writer } = chat
    const title = (run: string) => `Goal of ${run}`
    const launchInput = (run: string) => ({ source: { kind: "path", path: `${run}.workflow.yaml` }, summary: title(run), description: title(run) })
    // Every run started ten minutes ago, so what its open interval counts until the fork shows.
    const startedAt = Date.now() - 600_000
    const at = (second: number) => startedAt + second * 1_000
    const commit = (run: string, event: Parameters<typeof advanceTestWorkflow>[3], second: number) => advanceTestWorkflow(manager, store, run, event, at(second), wideBindings)
    const agentOf = async (run: string, attemptId: string) => (await workflowMembershipReader(reader).attempt(run, attemptId))!.sessionId
    const request = async (run: string, attemptId: string, second: number) => {
      const sessionId = await agentOf(run, attemptId)
      store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: at(second), type: "model.requested", version: 1, actor: "flywheel", payload: {} })
    }
    const recordTime = async (run: string, attemptId: string, activeMs: number) => recordSessionDuration(reader, writer, await agentOf(run, attemptId), activeMs)
    /** Starts an agent, which makes one request a second later. */
    const start = async (run: string, attemptId: string, second: number) => {
      await commit(run, { type: "ATTEMPT_STARTED", attemptId, conversationId: `${run}-${attemptId}` }, second)
      await request(run, attemptId, second + 1)
      const { position: _position, id: _id, seq: _seq, ...usage } = usageFact(0, await agentOf(run, attemptId), `${run}-${attemptId}-${second}`)
      store.append(usage)
    }
    const settle = async (run: string, attemptId: string, second: number, activeMs: number, fails = false) => {
      await recordTime(run, attemptId, activeMs)
      const conversationId = `${run}-${attemptId}`
      await commit(run, fails
        ? { type: "ATTEMPT_FAILED", failure: { attemptId, conversationId, kind: "fatal", reason: "broke" } }
        : { type: "ATTEMPT_SUCCEEDED", outcome: { attemptId, conversationId, handoff: { summary: "done" }, reassessment: null } }, second)
    }
    /** Launches a workflow of four lanes of two steps and a tail. Its first lane is done, and its second lane works since second 30. */
    const launch = async (run: string) => {
      await chat.input(run, "workflow", launchInput(run), { executionMode: "background", traceKind: "subagent", childHasOwnViewport: true })
      const control = wideControl(4)
      const compiled = parseWorkflowSessionFact({ type: "workflow.compiled", version: 11, actor: "flywheel", payload: {
        workflowDefinitionId: "input-mapped", workflowName: "Name in the file", userRequestArtifactId: "user-request", userRequestSha256: "a".repeat(64),
        definitionIds: [], skillIds: [], attempts: [], worstCaseAttempts: 8, verification: null, warnings: [],
      } })
      const queueFacts = queueFactsForState(null, flattenWorkflowView(control, wideBindings))
      await manager.publishWorkflow({
        id: run, description: title(run), workflowDefinitionId: "input-mapped", initialRoles: {},
        launchedFrom: { parentSessionId: sourceSessionId, conversationId: source.conversationId, workflowDefinitionId: "input-mapped", toolUseId: run, description: title(run) },
        facts: [compiled, buildContextInputSeededFact("input-mapped", "go"), buildWorkflowControlInitializedFact({ ...control, aggregateSeq: queueFacts.length + 2 }), ...queueFacts],
      })
      await commit(run, { type: "START" }, 0)
      await start(run, FIRST, 10)
      await settle(run, FIRST, 20, 8_000)
      await start(run, SECOND, 20)
      await start(run, WORKING, 30)
      await settle(run, SECOND, 40, 15_000)
    }
    /** Interrupts the run at second 60, after its second lane worked for 12 seconds. */
    const interrupt = async (run: string) => {
      await recordTime(run, WORKING, 12_000)
      await commit(run, { type: "ABORT", reason: "Interrupted" }, 60)
    }
    /** Runs the working agent and every agent left to its end, from `second` on. */
    const finish = async (run: string, second: number, fails = false) => {
      for (let now = second; ; now += 10) {
        const control = replayWorkflowControl(store.read({ aggregateId: `workflow:${run}` }))
        const running = control.attempts.find(({ state }) => state._tag === "running")?.id
        const next = running ?? admissibleExecutionInput(prepareExecution(control).control)?.attemptId
        if (next === undefined) return
        if (running === undefined) await start(run, next, now)
        await settle(run, next, now + 5, 90_000, fails)
      }
    }
    const resume = (run: string, second: number) => commit(run, { type: "RESUME", readers: {} }, second)
    /** Drops the superseded rows of the run's view, as the store does when a session closes. */
    const reclaim = async (run: string) => expect(await pruneSupersededWorkflowViewFacts(reader, writer, run)).toBeGreaterThan(0)
    const answer = (run: string, outcome: "ok" | "error" | "stopped") => chat.record("tool.result.recorded", 3, { toolUseId: run, outcome })
    const save = (...runs: string[]) => chat.exchange(...runs.map((id) => ({ id, name: "workflow", input: launchInput(id) })))
    /** The milliseconds from `second` to the fork that made `sessionId`. */
    const untilFork = (sessionId: string, second: number) => store.read({ aggregateId: `session:${sessionId}`, types: ["session.forked"] })[0]!.timestamp - at(second)
    return { ...chat, launch, agentOf, request, recordTime, interrupt, finish, resume, reclaim, answer, save, untilFork }
  }
  /** The line that a client draws for the agent of `attemptId`. */
  const agentLine = (block: AgentGroupBlock | undefined, attemptId: string) => block?.card && workflowCardLines(block.card, { status: block.status, live: [] })
    .find((line) => line.kind === "agent" && attemptId.startsWith(`${line.agentNodeId}:attempt:`))

  it("state what the source showed at the fork point, also in a fork of the fork, whatever the source's workflows and the store do later", async () => {
    const chat = await launchingChat()
    const { manager, sourceSessionId, cards } = chat
    for (const run of ["done", "canceled", "lost", "running", "paused"]) await chat.launch(run)
    await chat.finish("done", 50)
    await chat.answer("done", "ok")
    await chat.answer("canceled", "stopped")
    await chat.finish("lost", 50, true)
    await chat.answer("lost", "error")
    await chat.interrupt("paused")
    // The agent worked 5 seconds, waited, and answers a long request at the fork point.
    await chat.recordTime("running", WORKING, 5_000)
    await chat.request("running", WORKING, 100)
    await chat.save("done", "canceled", "lost", "running", "paused")
    const shown = await cards(sourceSessionId)
    expect(shown.get("done")).toMatchObject({ status: "completed", label: "Goal of done", linkUri: "flywheel://workflow/done", card: { done: 9, total: 9 } })
    expect(shown.get("lost")).toMatchObject({ status: "error", card: { failed: 4 } })

    const forkId = await manager.forkChat(sourceSessionId)
    const copied = await cards(forkId)
    for (const run of ["done", "canceled", "lost"]) expect(copied.get(run)).toEqual({ ...shown.get(run)!, copied: true })
    // Neither run had ended, so the fork shows the progress until the fork point and nothing live.
    for (const run of ["running", "paused"]) {
      const block = copied.get(run)!
      expect(block).toMatchObject({ status: "interrupted", label: `Goal of ${run}`, totalTokens: 330, linkUri: `flywheel://workflow/${run}`, card: { done: 2, total: 9 } })
      expect(block).not.toHaveProperty("pausedBy")
      expect(block).not.toHaveProperty("activeStartedAt")
    }
    expect(copied.get("paused")).toMatchObject({ duration: 50_000, card: shown.get("paused")!.card! })
    expect(agentLine(copied.get("paused"), WORKING)).toMatchObject({ state: "parked", activeMs: 12_000 })
    // The run and its agent worked on until the fork, which no fact of the run records.
    expect(copied.get("running")!.duration).toBe(10_000 + chat.untilFork(forkId, 20))
    expect(agentLine(copied.get("running"), WORKING)).toMatchObject({ state: "parked", activeMs: 5_000 + chat.untilFork(forkId, 100) })

    // In the source, a run is launched, and the others go on to their end. The store then drops what they superseded.
    await chat.launch("later")
    for (const run of ["lost", "paused"]) await chat.resume(run, 200)
    for (const run of ["lost", "running", "paused"]) {
      await chat.finish(run, 210)
      if (run !== "lost") await chat.answer(run, "ok")
      await chat.reclaim(run)
    }
    expect((await cards(sourceSessionId)).get("running")).toMatchObject({ status: "completed", card: { done: 9 } })
    expect(await cards(forkId)).toEqual(copied)

    const secondId = await manager.forkChat(forkId)
    expect(await cards(secondId)).toEqual(copied)
    // What supervises, settles, and deletes a chat's workflows finds none in a fork.
    const runs = createWorkflowSettingsReader(chat.reader)
    for (const id of [forkId, secondId]) {
      expect(await runs.listForParent(id)).toEqual([])
      expect(await runs.listForDeletion(id)).toEqual([])
    }
  })

  it("lose only the link once the run or the source is deleted and erased, also in a fork of the fork", async () => {
    const chat = await launchingChat()
    for (const run of ["done", "running"]) await chat.launch(run)
    await chat.finish("done", 50)
    await chat.answer("done", "ok")
    await chat.save("done", "running")
    const forkId = await chat.manager.forkChat(chat.sourceSessionId)
    const secondId = await chat.manager.forkChat(forkId)
    const copied = await chat.cards(secondId)
    expect(copied.get("done")).toMatchObject({ linkUri: "flywheel://workflow/done", card: { done: 9 } })

    chat.store.append({ aggregateId: "workflow:running", sessionId: "running", timestamp: Date.now(), type: "workflow.run.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: new Date().toISOString() } })
    expect(await chat.cards(forkId)).toEqual(new Map([["done", copied.get("done")!], ["running", unlinked(copied).get("running")!]]))

    await chat.remove(chat.sourceSessionId)
    for (const id of [forkId, secondId]) expect(await chat.cards(id)).toEqual(unlinked(copied))
    await chat.erase()
    for (const id of [forkId, secondId]) expect(await chat.cards(id)).toEqual(unlinked(copied))
  })
})
