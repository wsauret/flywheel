import { afterEach, describe, expect, it } from "bun:test"
import { buildMutationEvidence, buildMutationFileEvidence, readMutationEvidenceFiles } from "../../../../src/infra/substrate/file-mutations/mutation-evidence"
import { extractContent } from "../../../../src/infra/substrate/runtime-facts/tool-content"
import { asAsyncEventReadSurface, asAsyncEventWriter, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { planStoredAttachment } from "../../../../src/infra/substrate/stored-images"
import { inspectAnsweredDecision } from "../../../../src/orchestration/session/agent-input/agent-input-decision"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { ConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { readToolExecution } from "../../../../src/orchestration/session/runtime-facts/tool-execution-projection"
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
  const remove = async (sessionId: string) => {
    const plan = await manager.admitDeletion(sessionId)
    for (const target of plan.targets) await manager.finalizeDeletionTarget(target)
  }
  /** The ids of the calls that any fact of `sessionId` names. */
  const callsNamedIn = (sessionId: string) => new Set(store.read({ aggregateId: `session:${sessionId}` }).flatMap(({ payload }) => typeof payload.toolUseId === "string" ? [payload.toolUseId] : []))
  return { deps, store, manager, sourceSessionId, source, reader, writer, record, input, stage, exchange, rows, remove, callsNamedIn }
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
