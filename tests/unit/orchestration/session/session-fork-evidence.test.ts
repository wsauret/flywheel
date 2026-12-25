import { afterEach, describe, expect, it } from "bun:test"
import { buildMutationEvidence, buildMutationFileEvidence, readMutationEvidenceFiles } from "../../../../src/infra/substrate/file-mutations/mutation-evidence"
import { extractContent } from "../../../../src/infra/substrate/runtime-facts/tool-content"
import { asAsyncEventReadSurface, asAsyncEventWriter, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { planStoredAttachment } from "../../../../src/infra/substrate/stored-images"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache"
import { readSubagentParentRuns } from "../../../../src/orchestration/modules/subagents/history/subagent-history"
import { inspectAnsweredDecision } from "../../../../src/orchestration/session/agent-input/agent-input-decision"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { readToolExecution } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
import { recordSessionDuration } from "../../../../src/orchestration/session-store/duration"
import { childRunCreated } from "../../../helpers/subagent-runs"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir } from "./_session-manager-fixtures"

/** Records facts and messages in a chat, and reads the rows that a transcript of a chat shows. */
async function recordedChat() {
  const { deps, store } = makeDepsWithStore(makeTmpDir())
  const manager = createSessionManager(deps)
  const sourceSessionId = await manager.createChat({ name: "Source", initialState: "inactive" })
  const source = await manager.read(sourceSessionId)
  if (source?.kind !== "chat") throw new Error("expected chat")
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const record = async (type: string, version: number, payload: StoredFact["payload"], actor = "flywheel") => {
    await writer.append({ aggregateId: `session:${sourceSessionId}`, sessionId: sourceSessionId, timestamp: Date.now(), type, version, actor, payload })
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
  /** The subagent cards that a client shows for `sessionId`, by call. */
  const cards = async (sessionId: string) => {
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: { get: () => undefined }, projectRoot: deps.projectRoot })
    try {
      const view = cache.createSessionReader(sessionId, deps.projectRoot, "session")
      const history = await view.readConversation(session.conversationId)
      if (!history) throw new Error("expected history")
      const shown = await Promise.all(Array.from({ length: history.blockCount }, async (_, index) => view.projectBlock(await history.readBlock(index))))
      return new Map(shown.flatMap((block) => block.kind === "agentGroup" ? [[block.toolUseId, block] as const] : []))
    } finally { await cache.dispose() }
  }
  const remove = async (sessionId: string) => {
    const plan = await manager.admitDeletion(sessionId)
    for (const target of plan.targets) await manager.finalizeDeletionTarget(target)
  }
  /** The ids of the calls that any fact of `sessionId` names. */
  const callsNamedIn = (sessionId: string) => new Set(store.read({ aggregateId: `session:${sessionId}` }).flatMap(({ payload }) => typeof payload.toolUseId === "string" ? [payload.toolUseId] : []))
  return { deps, store, manager, sourceSessionId, source, reader, writer, record, input, stage, exchange, rows, cards, remove, callsNamedIn }
}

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
    const work = async (child: string, type: string, version: number, payload: StoredFact["payload"], actor = "flywheel") => {
      await writer.append({ aggregateId: `session:${child}`, sessionId: child, timestamp: Date.now(), type, version, actor, payload })
    }
    const start = (child: string, childRunId = child) => writer.append({
      ...childRunCreated({ childSessionId: child, childRunId, parentSessionId: sourceSessionId, parentToolCallId: child, description: `Goal of ${child}` }),
      aggregateId: `session:${child}`, sessionId: child, timestamp: Date.now(),
    })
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
    const dispatch = async (child: string) => {
      await chat.input(child, "subagent", { persona: "explorer", description: `Goal of ${child}` })
      await chat.record("session.child.linked", 1, { childSessionId: child, lastUpdated: new Date().toISOString() })
      await start(child)
      await operate(child, `${child}-read`)
    }
    const answer = (child: string) => chat.record("tool.result.recorded", 3, { toolUseId: child, outcome: "ok" })
    const save = (...children: string[]) => chat.exchange(...children.map((id) => ({ id, name: "subagent", input: { persona: "explorer", description: `Goal of ${id}` } })))
    return { ...chat, work, start, operate, settle, dispatch, answer, save }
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
    for (const [type, timestamp] of [["model.requested", 10_000], ["model.response_received", 13_000]] as const) {
      await chat.writer.append({ aggregateId: "session:running", sessionId: "running", timestamp, type, version: 1, actor: "flywheel", payload: {} })
    }
    await chat.dispatch("paused")
    await chat.work("paused", "subagent.paused", 1, { childRunId: "paused", pausedBy: "person" })
    await recordSessionDuration(chat.reader, chat.writer, "paused", 4_000)
    await chat.save("done", "cut", "lost", "running", "paused")
    const shown = await cards(sourceSessionId)
    expect(shown.get("done")).toMatchObject({ status: "completed", summary: "Handoff of done", model: "test-model", totalToolCount: 1, totalTokens: 30, duration: 9_000, linkUri: "flywheel://session/done" })

    const forkId = await manager.forkChat(sourceSessionId)
    const copied = await cards(forkId)
    for (const child of ["done", "cut", "lost"]) expect(copied.get(child)).toEqual(shown.get(child)!)
    // Neither call had settled, so the fork shows the work until the fork point and nothing live.
    for (const [child, duration] of [["running", 5_000], ["paused", 4_000]] as const) {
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

  it("lose the figures and the link, and still show, once the source is deleted", async () => {
    const chat = await dispatchingChat()
    await chat.dispatch("done")
    await chat.settle("done", "completed", 9_000)
    await chat.answer("done")
    await chat.save("done")
    const forkId = await chat.manager.forkChat(chat.sourceSessionId)
    const secondId = await chat.manager.forkChat(forkId)
    expect((await chat.cards(secondId)).get("done")).toMatchObject({ linkUri: "flywheel://session/done" })

    await chat.remove(chat.sourceSessionId)

    for (const id of [forkId, secondId]) {
      const card = (await chat.cards(id)).get("done")
      expect(card).toMatchObject({ status: "completed", description: "Goal of done", totalToolCount: 0 })
      expect(card).not.toHaveProperty("linkUri")
      expect(card).not.toHaveProperty("model")
    }
  })
})
