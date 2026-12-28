import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import "../../../scripts/shipped-modules.js"
import { resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import type { ConversationMessage } from "../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createEmit, EventBus } from "../../../src/infra/substrate/events/event-bus.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../src/infra/substrate/store/sqlite-event-store.js"
import { createProviderRequestAuditWriter } from "../../../src/orchestration/agent-runtime/llm/provider-request-audit.js"
import { stableSystemPrompt } from "../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { runAgentLoop } from "../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import { createTurnUsageTracker } from "../../../src/orchestration/agent-runtime/request/usage/turn-usage-tracker.js"
import { createRunnerBusBridge } from "../../../src/orchestration/agent-runtime/runner/bus-bridge.js"
import { emitAgentStreamEvent } from "../../../src/orchestration/agent-runtime/runner/stream-events/runner-stream-events.js"
import type { RuntimeTool } from "../../../src/orchestration/agent-runtime/tools/types.js"
import { ChatTurnMailbox } from "../../../src/orchestration/chat/turn-mailbox.js"
import { describeCodeModeTools } from "../../../src/orchestration/modules/code-mode/descriptors.js"
import { createCodeModeService } from "../../../src/orchestration/modules/code-mode/service.js"
import { createCodeTool } from "../../../src/orchestration/modules/code-mode/tool.js"
import { tryOpenConversationTree } from "../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createConversationTreeWriter } from "../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { DEFAULT_FOREGROUND_HOLD_MS } from "../../../src/orchestration/agent-runtime/tools/kernel-tool-deps.js"
import { createSessionManager } from "../../../src/orchestration/session/manager.js"
import { subscribeSessionRuntimeFacts } from "../../../src/orchestration/session/persistence/create-session-infra.js"
import { createSessionFactWriter } from "../../../src/orchestration/session/persistence/session-fact-writer.js"
import { RequestToolMap } from "../../helpers/request-tool-surface.js"
import { asModelClient, fakeAttempt } from "../../unit/orchestration/agent-runtime/_model-client.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../helpers/directories.js"

export type Mode = "ordinary" | "nested"
export type Schedule = "stream" | "saved" | "split"
export type Cut = "request" | "input" | "assistant" | "before-A" | "receipt-A" | "result-A" | "before-B" | "receipt-B" | "result-B" | "checkpoint" | "display" | "history"
export interface Chat { sessionId: string; conversationId: string }

export function openProject(root: string) {
  const accountHome = join(root, "home")
  const projectRoot = join(root, "project")
  mkdirSync(accountHome, { recursive: true })
  mkdirSync(projectRoot, { recursive: true })
  const directories = { accountHome, ...projectFolders(projectRoot), userDataRoot: join(accountHome, ".flywheel") }
  const db = resolveEventStoreDbFile(projectStateDir(projectRoot))
  const store = createSqliteEventStore(db)
  const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
  return { store, db, manager, directories, reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), receipts: join(root, "receipts") }
}

type Project = ReturnType<typeof openProject>

export function receipts(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : []
}

export async function createChat(project: Project): Promise<Chat> {
  const sessionId = await project.manager.createChat({ name: "Test", initialState: "active" })
  const session = await project.manager.read(sessionId)
  assert.ok(session?.kind === "chat")
  return { sessionId, conversationId: session.conversationId }
}

export async function openTree(project: Project, chat: Chat) {
  const tree = await tryOpenConversationTree({ ...chat, store: project.reader, writer: project.writer })
  assert.ok(tree)
  return tree
}

/** A scripted model uses real dispatch, Code Mode, and session persistence. Only
 *  the external service is inert: its acknowledgement is a separate file. */
export async function runTurn(project: Project, chat: Chat, mode: Mode, schedule: Schedule, mark: (cut: Cut) => void, intent: "start" | "resume" | "drop" | "repeat" = "start") {
  const { sessionId, conversationId } = chat
  const { projectRoot, userDataRoot } = project.directories
  const tree = await openTree(project, chat)
  const history = createConversationTreeWriter({ tree })
  const mailbox = new ChatTurnMailbox()
  if (intent === "resume" || intent === "repeat") mailbox.enqueueResume()
  else await history.commitUserTurn({ kind: "user", content: "Submit once.", origin: "human" })
  const priorMessages = (await tree.buildContext()).messages
  const assistant = Promise.withResolvers<void>()
  const firstResult = Promise.withResolvers<void>()
  const checkpoint = Promise.withResolvers<void>()
  // Holding the handler alone leaves its input free to race the assistant
  // save. Hold the nested input before it reaches SQLite instead.
  const afterSave = schedule === "saved" ? "call#1" : schedule === "split" ? "call#2" : undefined
  const facts = createSessionFactWriter({ sessionId, writer: {
    ...project.writer,
    async append(event) {
      if (afterSave && event.type === "tool.input.completed" && event.payload.toolUseId === afterSave) await assistant.promise
      return project.writer.append(event)
    },
  }, onStored(fact) {
    if (fact.type === "tool.input.completed" && !fact.payload.parentToolUseId) mark("input")
    if (fact.type !== "tool.result.recorded") return
    if (!fact.payload.parentToolUseId) mark("display")
    else if (fact.payload.toolUseId === "call#1") {
      mark("result-A")
      firstResult.resolve()
    } else mark("result-B")
  } })
  const bus = new EventBus()
  const bridge = createRunnerBusBridge({ sessionId, emit: createEmit(bus) })
  const subscriber = subscribeSessionRuntimeFacts(bus, { sessionId, sessionEventWriter: facts, requireWriterBarrier: false, requireStoredFacts: true })
  const requestAudit = createProviderRequestAuditWriter({ sessionId, writer: facts, identity: { providerSessionKey: conversationId, conversationId }, promptKind: "chat", resolveTreeLeafEntryId: () => tree.getLeafId() })
  const service = createCodeModeService()
  const submit: RuntimeTool = {
    name: "submit", action: "shell_exec", description: "Submit one item", isConcurrencySafe: false,
    inputSchema: { type: "object", properties: { item: { type: "string", enum: ["A", "B"] } }, required: ["item"], additionalProperties: false },
    async execute({ item }, context) {
      assert.ok(item === "A" || item === "B")
      if (mode === "ordinary" && schedule === "saved") await assistant.promise
      mark(`before-${item}`)
      if (intent !== "drop" || item !== "A") appendFileSync(project.receipts, `${item}:${context.toolUseId}\n`, { flush: true })
      mark(`receipt-${item}`)
      return { content: `accepted:${item}`, outcome: "ok" }
    },
  }
  const tools = new RequestToolMap([[submit.name, submit]])
  const code = createCodeTool({ tools: describeCodeModeTools(tools, undefined), service, holdMs: DEFAULT_FOREGROUND_HOLD_MS, has: () => true, ready: async () => {} })
  tools.set(code.name, code)
  const requests: ConversationMessage[][] = []
  const client = asModelClient({ ...fakeAttempt("openai_api", "test-model"), async *streamWithTools(options) {
    requests.push([...options.messages])
    await options.onDispatch?.()
    if (requests.length === 1 && intent !== "resume") {
      const toolUseId = intent === "repeat" ? "duplicate" : "call"
      const name = mode === "ordinary" ? "submit" : "code"
      const input = mode === "ordinary" ? { item: "A" } : { input: 'return [await tools.submit({item:"A"}),await tools.submit({item:"B"})]' }
      mark("request")
      yield { kind: "tool_input_start", toolUseId, name }
      yield { kind: "tool_use", toolCall: { id: toolUseId, name, input } }
      // The model stream may still be open as actions settle. Pin its end
      // before both actions, between them, or after the checkpoint.
      if (schedule === "stream") await checkpoint.promise
      if (schedule === "split") await firstResult.promise
      yield { kind: "done", stopReason: "tool_use" }
    } else {
      yield { kind: "text_delta", text: "Done.", blockKey: "reply" }
      yield { kind: "done", stopReason: "end_turn" }
    }
  } })
  const context = { options: bridge, contextWindow: 100_000, costTracker: createTurnUsageTracker({ emit: bridge.onEvent, budgetStreamId: sessionId }), providerSessionKey: conversationId, parentToolUseId: undefined, thinking: { sawDelta: false }, tools }
  history.beginTurn()
  try {
    const result = await runAgentLoop({
      ...chat, client, tools, systemPrompt: stableSystemPrompt("Work offline."), instruction: null,
      executionCwd: projectRoot, ...projectFolders(projectRoot), userDataRoot, providerSessionKey: conversationId, promptCacheKey: conversationId, artifactScopeId: sessionId, retrievalSessionId: sessionId,
      sessionEventWriter: facts, sessionEventReader: project.reader, sessionEventStore: project.reader, requestAudit,
      persistence: { history: { append: history.enqueueMessage, reserveId: () => tree.allocateId(), releaseId: id => tree.releaseId(id) }, committedTree: () => tree.getState() },
      seed: { kind: "resume", priorMessages }, inputSource: mailbox, completeOnIdle: {}, humanFacing: true,
      awaitDurableFacts: subscriber.awaitDurableFacts,
      async flushCanonicalMessages(ids, swaps) {
        await history.flushSavePoint(ids, swaps)
        if (ids?.size) {
          mark("assistant")
          assistant.resolve()
        }
        if (swaps?.length) mark("history")
      },
      onEvent(event) {
        if (event.kind === "tool_result_available") {
          mark("checkpoint")
          checkpoint.resolve()
        }
        if (event.kind !== "provider_status" && event.kind !== "stream_retry" && event.kind !== "stream_resample") emitAgentStreamEvent(event, context)
      },
    })
    assert.equal(result.kind, "completed")
    await history.endTurn()
    await subscriber.awaitDurableFacts()
    assert.equal(subscriber.getPersistenceFailure(), null)
    assert.equal(mailbox.hasPending, false)
    return requests
  } finally {
    subscriber.unsubscribe()
    facts.dispose()
    tree.dispose()
    await service.dispose()
  }
}

if (import.meta.main) {
  const [root, mode, schedule, cut, intent] = process.argv.slice(2)
  assert.ok(root && cut && process.send)
  assert.ok(mode === "ordinary" || mode === "nested")
  assert.ok(schedule === "stream" || schedule === "saved" || schedule === "split")
  assert.ok(intent === "start" || intent === "drop")
  const project = openProject(root)
  const chat = await createChat(project)
  await runTurn(project, chat, mode, schedule, phase => {
    if (phase !== cut) return
    process.send?.({ chat, phase })
    // Nothing after the selected boundary may commit while the parent kills us.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000)
    throw new Error(`Parent missed ${phase}`)
  }, intent)
  throw new Error(`Did not reach ${cut}`)
}
