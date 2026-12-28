import { afterEach, beforeEach, expect, it } from "bun:test"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks"
import type { ToolInput } from "../../../../src/infra/substrate/output/output-projection-events"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories"
import { countStateRequests } from "../../../helpers/state-requests"
import type { StageSessionContentNodes } from "../../../../src/infra/substrate/session-content"
import { buildMutationDiffEntries } from "../../../../src/infra/substrate/file-mutations/mutation-diff-evidence"
import { buildMutationEvidence } from "../../../../src/infra/substrate/file-mutations/mutation-evidence"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const directories = temporaryDirectories()
let baseDir: string
let store: LocalSqliteEventStore
beforeEach(() => {
  baseDir = directories("transcript-child-work-count-")
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
})
afterEach(async () => { await store.close() })

async function createChat() {
  const manager = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store })
  const sessionId = await manager.createChat({ name: "Chat" })
  const conversationId = (await manager.listMetadata()).sessions.find((session) => session.id === sessionId)?.conversationId
  if (!conversationId) throw new Error("missing conversation id")
  return { sessionId, conversationId }
}
function appendSessionFact(sessionId: string, fact: Omit<EventStoreAppend, "aggregateId" | "sessionId" | "timestamp">) {
  return store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now() })
}

it.each([3, 30])("materializes one newest child for each card change with %s earlier operations", async (historyLength) => {
  const { sessionId } = await createChat()
  const childId = `${sessionId}-child`
  const operationPositions = new Set<number>()
  const appendOperation = (index: number, toolName = "read", input: ToolInput = { path: `src/file-${index}.ts` }, parentToolUseId?: string) => {
    const fact = appendSessionFact(childId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
      toolUseId: `call-${index}`, providerCallId: `call-${index}`, providerToolName: toolName, modelRequestId: "request-1", toolName, input, ...(parentToolUseId ? { parentToolUseId } : {}), inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
    } })
    operationPositions.add(fact.position)
  }
  for (let index = 0; index < historyLength; index++) appendOperation(index)
  const { reader, take } = countStateRequests(asAsyncEventReadSurface(store))
  const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: { get: () => undefined }, projectRoot: baseDir })
  const card: AnyBlock = { kind: "agentGroup", containerKind: "subagent", id: "dispatch", toolUseId: "dispatch", label: "Explorer", description: "Read files",
    children: [], totalToolCount: 0, status: "active", timestamp: 1, linkUri: `flywheel://session/${childId}`, model: "test" }
  try {
    for (let change = 0; change < 3; change++) {
      if (change > 0) appendOperation(historyLength + change - 1)
      const projected = await cache.projector(sessionId)(card)
      expect(projected).toMatchObject({ activity: { name: "Read", detail: `file-${historyLength + change - 1}.ts` } })
      expect(projected.kind === "agentGroup" && projected.children).toHaveLength(1)
      const materialized = take().flatMap((request) => request.query?.positions ?? []).filter((position) => operationPositions.has(position))
      expect(materialized).toHaveLength(1)
    }
    const check = async (name: string, detail = "") => {
      expect(await cache.projector(sessionId)(card)).toMatchObject({ activity: { name, detail } })
    }
    appendOperation(100, "bash", { command: "ls", summary: "Check the files" })
    await check("Bash", "Check the files")
    appendOperation(101, "code", { input: "await tools.example.lookup({id: 7})" })
    await check("Bash", "Check the files")
    appendOperation(102, "example.lookup", { id: 7 }, "call-101")
    appendOperation(103, "process", { action: "wait" })
    await check("example.lookup", "[id=7]")
    appendOperation(104, "read", { path: "src/parser.ts" }, "call-101")
    await check("Read", "parser.ts")
    appendOperation(105, "ask_user", { question: "Proceed?", options: ["Yes", "No"] })
    await check("Ask User")
    appendOperation(106, "subagent", { persona: "explorer", description: "Inspect layout" })
    await check("Explorer", "Inspect layout")
    appendOperation(107, "workflow", { summary: "Review the files" })
    await check("Review the files")
    appendOperation(108, "message_session", {})
    appendSessionFact(childId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "call-108", outcome: "ok", details: { contractRead: true } } })
    await check("Read", "message_session tool contract")
    appendOperation(109, "bash", { command: "generate", mutates: true, summary: "Generate the file" })
    await check("Edit", "Generate the file")
    const stage: StageSessionContentNodes = async (nodes) => store.stageSessionContentNodes(childId, nodes)
    const files = [{ path: "src/generated.ts", change: "added" as const, unifiedDiff: "@@ -0,0 +1 @@\n+generated\n" }]
    const mutationEvidence = await buildMutationEvidence(await buildMutationDiffEntries({ version: 1, files, omissions: [] }, "call-109", stage), stage)
    appendSessionFact(childId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "call-109", outcome: "error", details: { mutationEvidence } } })
    await check("Write", "generated.ts")
  } finally { await cache.dispose() }
})

it.each(["direct", "script"])("reads only the selected %s card's operation history in a fixed number of requests regardless of sibling count", async (launch) => {
  const nested = launch === "script"
  const callId = (index: number) => nested ? `script#${index + 1}` : `dispatch-${index}`
  // A chat with hundreds of subagents opens through the state Worker, where each read is a round trip.
  async function readsFor(children: number, selected: number): Promise<number> {
    const { sessionId, conversationId } = await createChat()
    const tree = await tryOpenConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    if (!tree) throw new Error("Missing parent conversation")
    if (nested) await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "script", name: "code", input: { input: "return await agent('Read files')" } }] })
    for (let index = 0; index < children; index += 1) {
      const id = callId(index)
      const childSessionId = `${sessionId}-child-${index}`
      const input = { kind: "dispatch", persona: "explorer", description: "Read files" }
      appendSessionFact(sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
        ...(nested ? { parentToolUseId: "script" } : {}),
        toolUseId: id, providerCallId: id, providerToolName: "subagent", modelRequestId: "request-1", toolName: "subagent", input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      } })
      appendSessionFact(sessionId, { type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, outcome: "ok" } })
      if (!nested) {
        await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id, name: "subagent", input }] })
        await tree.appendMessage({ kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "done" }] })
      }
      appendSessionFact(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId, lastUpdated: new Date().toISOString() } })
      appendSessionFact(childSessionId, { type: "child_run.created", version: 4, actor: "flywheel", payload: {
        childSessionId, childRunId: id, conversationId: `${childSessionId}-conversation`, parentSessionId: sessionId, parentConversationId: conversationId, parentToolCallId: id,
        persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: id },
        admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd: baseDir, budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "Read files",
      } })
      appendSessionFact(childSessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
        toolUseId: `${childSessionId}-read`, providerCallId: `${childSessionId}-read`, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: { path: "a" }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      } })
      // The card must measure the single recorded operation, not trust the run summary.
      appendSessionFact(childSessionId, { type: "subagent.completed", version: 6, actor: "flywheel", payload: { publications: [],
        childRunId: id, status: "completed", isError: false, durationMs: 10, totalTokens: 20, toolUses: 9, result: "Done", resultBytes: 4, resultSha256: "sha", resultPreview: "Done",
      } })
    }
    tree.dispose()
    const { reader: counted, take } = countStateRequests(asAsyncEventReadSurface(store))
    const cache = createTranscriptProjectionCache({ reader: counted, projectionReader: counted, sessionStore: { get: () => undefined }, projectRoot: baseDir })
    try {
      const history = await cache.read(sessionId, conversationId, baseDir)
      const cardId = `tool:${callId(selected)}`
      const card = await history?.readBlock(history.indexOf(cardId))
      expect(card).toMatchObject({ kind: "agentGroup", status: "completed", totalToolCount: 1 })
      const operations = await history?.groupChildren(cardId)
      expect(operations?.blockCount).toBe(1)
      expect(await operations?.readBlock(0)).toMatchObject({ id: `${sessionId}-child-${selected}-read#${callId(selected)}` })
      const requests = take()
      const histories = new Set<string>()
      for (const { query } of requests) {
        if (!query?.types?.includes("tool.input.completed")) continue
        for (const id of query.aggregateIds ?? (query.aggregateId ? [query.aggregateId] : [])) {
          if (id !== `session:${sessionId}`) histories.add(id)
        }
      }
      expect([...histories]).toEqual([`session:${sessionId}-child-${selected}`])
      return requests.length
    } finally { await cache.dispose() }
  }
  expect(await readsFor(6, 2)).toBe(await readsFor(1, 0))
})

it("advances a resident transcript through each move of its chat with reads that grow with neither history nor moves", async () => {
  async function movesOver(historyLength: number, earlierMoves: number) {
    const { sessionId, conversationId } = await createChat()
    const tree = await tryOpenConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    if (!tree) throw new Error("Missing conversation")
    let calls = 0
    const read = async () => {
      const id = `read-${calls++}`
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id, name: "read", input: { path: "a.ts" } }] })
      await tree.appendMessage({ kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "a" }] })
    }
    let moves = 0
    const move = async () => {
      const id = `move-${moves}`
      const directory = join(baseDir, `worktree-${moves++}`)
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id, name: "change_directory", input: { path: directory } }] })
      await tree.appendMessage({ kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "moved" }], executionDirectory: directory })
      await read()
      return { directory, readId: `read-${calls - 1}` }
    }
    for (let index = 0; index < historyLength; index += 1) await read()
    for (let index = 0; index < earlierMoves; index += 1) await move()
    const { reader, take } = countStateRequests(asAsyncEventReadSurface(store))
    const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: { get: () => undefined }, projectRoot: baseDir })
    try {
      await cache.read(sessionId, conversationId, baseDir)
      take()
      const counts: number[] = []
      for (let change = 0; change < 3; change += 1) {
        const { directory, readId } = await move()
        const history = await cache.read(sessionId, conversationId, baseDir)
        // A call after the move resolves its path in the directory that the move named.
        expect(await history?.readBlock(history.indexOf(`tool:${readId}`))).toMatchObject({ linkUri: pathToFileURL(join(directory, "a.ts")).href })
        counts.push(take().length)
      }
      return counts
    } finally {
      await cache.dispose()
      tree.dispose()
    }
  }
  expect(await movesOver(30, 5)).toEqual(await movesOver(3, 1))
})
