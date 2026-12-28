import { tmpdir } from "node:os"
import { describe, expect, it, spyOn } from "bun:test"
import { appendProviderHistory, captureForkMessages, createLoopMessageWriters, seedAgentLoopTurn } from "../../../../../../src/orchestration/agent-runtime/loop/turn/agent-loop-history.js"
import { emitUser } from "../../../../../../src/orchestration/agent-runtime/runner/emit.js"
import type { RuntimeEvent } from "../../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js"
import { runAgentLoop } from "../../../../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import { runWithResilience } from "../../../../../../src/orchestration/agent-runtime/runner/agent-resilience.js"
import { AllCandidatesExhaustedError, QuotaExhaustedError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { normalizeProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { FUNCTION_TOOL_PRESENTATION, type ProviderStreamEvent, type ServingAttempt } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { SessionNoticeOperation } from "../../../../../../src/infra/substrate/events/session-notice.js"
import { withRequestAdmission, ownHistoryTarget } from "../../_model-client.js"
import { fixedRequestToolSurface, RequestToolMap } from "../../../../../helpers/request-tool-surface.js"
import { chain, fakeAvailability, fakeClient, subscriptionCandidate } from "../../llm/_provider-chain-harness.js"
import { Redacted } from "effect"
import { createAnthropicAdapter, type AnthropicOperations } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic.js"
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages.js"
import * as fs from "node:fs"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createConversationTreeWriterController } from "../../../../../../src/orchestration/chat/tree-writer.js"
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { notRunToolResult } from "../../../../../../src/orchestration/session/conversation/tree/conversation-history-correction.js"

import { createModelReminders } from "../../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js"
import { parseRuntimeReminder } from "../../../../../../src/infra/providers/llm/runtime-reminder-format.js"
import { LOCAL_ENVIRONMENT } from "../../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js"
import { SHELL_CAPABILITIES } from "../../../../../helpers/prompt-capabilities.js"
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const attempt: ServingAttempt = {
  accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model",
  toolPresentation: FUNCTION_TOOL_PRESENTATION,
  contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: true,
  priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
}

describe("the environment of a model step", () => {
  const temporaryDirectory = temporaryDirectories()

  it("states at the next user input that the directory became or stopped being a repository, with no file call on the loop", async () => {
    const executionCwd = temporaryDirectory("model-step-git-")
    const messages: ConversationMessage[] = []
    const step = async (content: string) => {
      messages.push({ kind: "user", origin: "human", content })
      const appended: ConversationMessage[] = []
      using stats = spyOn(fs, "statSync")
      using exists = spyOn(fs, "existsSync")
      await appendProviderHistory({
        attempt: { ...attempt, messagesToAppend: createModelReminders("test-model", 100_000) },
        messages, executionCwd, capabilities: SHELL_CAPABILITIES,
        append: async (message) => { appended.push(message); return message },
      })
      expect([...stats.mock.calls, ...exists.mock.calls]).toEqual([])
      messages.push(...appended)
      return appended.flatMap((message) => message.kind === "user" && typeof message.content === "string" ? [parseRuntimeReminder(message.content)] : [])
    }

    expect(await step("Start.")).toContainEqual(expect.objectContaining({ kind: "environment", isGitRepo: false }))
    mkdirSync(join(executionCwd, ".git"))
    expect(await step("I ran git init.")).toEqual([{ kind: "environment-update", isGitRepo: true }])
    expect(await step("Go on.")).toEqual([])
    rmSync(join(executionCwd, ".git"), { recursive: true })
    expect(await step("I removed it.")).toEqual([{ kind: "environment-update", isGitRepo: false }])
  })

  it("states the facts of the agent's execution environment", async () => {
    const facts = { workingDirectory: "/machine/project", isWorktree: false, isGitRepo: true, platform: "linux", shell: "bash", osVersion: "Linux 6.12.0" }
    const appended: ConversationMessage[] = []
    await appendProviderHistory({
      attempt: { ...attempt, messagesToAppend: createModelReminders("test-model", 100_000) },
      messages: [{ kind: "user", origin: "human", content: "Start." }], executionCwd: "/machine/project", capabilities: SHELL_CAPABILITIES,
      executionEnvironment: { ...LOCAL_ENVIRONMENT, facts: async (cwd) => ({ ...facts, kind: "environment", workingDirectory: cwd }) },
      append: async (message) => { appended.push(message); return message },
    })
    const reminders = appended.flatMap((message) => message.kind === "user" && typeof message.content === "string" ? [parseRuntimeReminder(message.content)] : [])
    expect(reminders).toContainEqual(expect.objectContaining({ kind: "environment", ...facts }))
  })
})

describe("captureForkMessages", () => {
  it("prefers committed history and omits the source session tier from both fork paths", async () => {
    const tier: ConversationMessage = { kind: "user", content: "Session: source", origin: "system", framing: "agent-host" }
    const kept: ConversationMessage[] = [
      { kind: "user", content: "engine text", origin: "system", framing: "claude" },
      { kind: "user", content: "the brief" },
      { kind: "assistant", content: [{ type: "text", text: "waiting" }] },
      { kind: "user", content: "<subagent_notifications/>", origin: "system", runtimeNotice: true },
    ]
    const history = [kept[0]!, tier, ...kept.slice(1)]
    expect(await captureForkMessages(history)).toEqual(kept)
    const stale: ConversationMessage[] = [{ kind: "user", content: "stale live conversation" }]
    expect(await captureForkMessages(stale, async () => history)).toEqual(kept)
  })
})

/** Seeds a resume life over `messages`, as the loop seeds one, and echoes its trailing user turn to `onUserMessage`. */
async function seedResume(messages: ConversationMessage[], onUserMessage: Parameters<typeof seedAgentLoopTurn>[0]["onUserMessage"]): Promise<void> {
  await seedAgentLoopTurn({ seed: { kind: "resume", priorMessages: messages }, messages, instruction: null, onUserMessage, pushUser: () => { throw new Error("a resume seed appends no user message") } })
}

describe("resume-seeded turn echo", () => {
  it("carries the recorded message's identities through the live user event, including seeded turns", async () => {
    const events: RuntimeEvent[] = []
    const observe = (content: Parameters<typeof emitUser>[1], origin: "user" | "system", identity?: { submissionIds?: readonly string[]; dispatchIds?: readonly string[] }) => emitUser((event) => events.push(event), content, origin, undefined, identity)
    const recorded: ConversationMessage[] = []
    const writers = createLoopMessageWriters({
      messages: () => recorded, history: { append: () => {} }, onUserMessage: observe, onSystemMessage: undefined, assistantContentCommitted: () => {},
    })
    await writers.pushUser("Work.", true, { dispatchIds: ["cell"], origin: "human", submissionIds: ["client"] })
    await seedResume([...recorded], observe)
    expect(events.flatMap((event) => event.type === "model.user_message.recorded" ? [event.data.message] : [])).toEqual([
      { content: [{ type: "text", text: "Work." }], origin: "user", submissionIds: ["client"], dispatchIds: ["cell"] },
      { content: [{ type: "text", text: "Work." }], origin: "user", submissionIds: ["client"], dispatchIds: ["cell"] },
    ])
  })

  it("echoes the seeded system-origin user turn past transcript-only notices", async () => {
    const messages: ConversationMessage[] = [
      { kind: "assistant", content: [{ type: "text", text: "done" }] },
      { kind: "user", content: "reply with exactly: second life works", origin: "system" },
      { kind: "system", content: "learning reconciliation notice" },
    ]
    const echoed: unknown[] = []
    await seedResume(messages, (content, origin) => echoed.push({ content, origin }))
    expect(echoed).toEqual([{ content: "reply with exactly: second life works", origin: "system" }])
  })

  it("stays silent when the seeded conversation does not end in a user turn", async () => {
    const messages: ConversationMessage[] = [
      { kind: "user", content: "hi" },
      { kind: "assistant", content: [{ type: "text", text: "hello" }] },
    ]
    const echoed: unknown[] = []
    await seedResume(messages, (content) => echoed.push(content))
    expect(echoed).toEqual([])
    await seedResume([], (content) => echoed.push(content))
    expect(echoed).toEqual([])
  })
})

describe("assistant append", () => {
  it("starts the append of every result that closes the assistant's calls in the tick of the assistant's own append", async () => {
    const appended: string[] = []
    const writers = createLoopMessageWriters({
      messages: () => [],
      // A save point can drain the writer whenever an append yields, so a result
      // that starts after the assistant's append yields can miss its batch.
      history: { append: (message) => { appended.push(message.kind); return Promise.resolve() } },
      onUserMessage: undefined, onSystemMessage: undefined, assistantContentCommitted: () => {},
    })
    const call = { id: "tool_write", name: "write" }
    const pending = writers.pushAssistant([{ type: "tool_use", ...call, input: {} }], undefined, true, undefined, [notRunToolResult(call, "stopped")])
    expect(appended).toEqual(["assistant", "toolResult"])
    await pending
  })
})

describe("provider cap save point", () => {
  it("retains text-only failure through real canonical writes, replacement, and the next user turn", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "assistant-attempt-history-"))
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    const writer = createConversationTreeWriterController({
      conversationId: "conversation", sessionId: "session", ...projectFolders(projectRoot), store: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
    })
    try {
      await writer.commitUserTurn("work")
      const initial = await writer.buildContext()
      writer.beginTurn()
      const client = chain({
        candidates: [subscriptionCandidate("chatgpt"), subscriptionCandidate("github_copilot")],
        availability: fakeAvailability({}).availability,
        subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
        build: async (provider) => ({
          ...fakeClient(provider, async function* () {}),
          async *streamWithTools(options) {
            if (provider === "chatgpt") {
              yield { kind: "text_delta" as const, text: "retained partial", blockKey: "text" }
              throw normalizeProviderAttemptFailure(new QuotaExhaustedError("cap"))
            }
            const rebuilt = await writer.buildContext()
            expect(options.messages).toEqual(rebuilt.messages)
            expect(rebuilt.messages).toContainEqual(expect.objectContaining({
              kind: "assistant", incomplete: true, content: [{ type: "text", text: "retained partial" }],
            }))
            yield { kind: "text_delta" as const, text: "finished", blockKey: "text" }
            yield { kind: "done" as const, stopReason: "end_turn" as const }
          },
        }),
      })
      const result = await runAgentLoop({
        client, tools: await fixedRequestToolSurface(new RequestToolMap()), systemPrompt: () => stableSystemPrompt("test"),
        instruction: null, executionCwd: projectRoot, userDataRoot: `${projectRoot}/.test-account`, ...projectFolders(projectRoot), providerSessionKey: "conversation", promptCacheKey: "conversation",
        artifactScopeId: "session", retrievalSessionId: "session",
        persistence: { history: { append: writer.recordCanonicalMessage } },
        seed: { kind: "resume", priorMessages: [...initial.messages] }, onEvent: () => {},
        flushCanonicalMessages: writer.flushSavePoint,
      })
      expect(result).toEqual({ kind: "completed" })
      await writer.endTurn()
      await writer.commitUserTurn("next question")
      const rebuilt = await writer.buildContext()
      expect(rebuilt.messages.filter((message) => message.kind === "user").map((message) => message.content)).toEqual(["work", "next question"])
      expect(rebuilt.messages).toContainEqual(expect.objectContaining({
        kind: "assistant", incomplete: true, content: [{ type: "text", text: "retained partial" }],
      }))
    } finally {
      await writer.dispose()
      store.close()
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it.each(["handoff", "terminate", "suspend", "staged"] as const)("applies failed-provider %s batch policy once before replacement", async (mode) => {
    const history: ConversationMessage[] = []
    const requests: ConversationMessage[][] = []
    const builds: string[] = []
    let executions = 0
    const completed = Promise.withResolvers<void>()
    const name = mode === "handoff" ? "handoff" : "probe"
    const tool: RuntimeTool = {
      name, action: "ui_meta", description: name, inputSchema: { type: "object" }, isConcurrencySafe: true,
      execute: async () => {
        executions++
        completed.resolve()
        return {
          content: "actual result", outcome: "ok",
          ...(mode === "handoff" || mode === "terminate" ? { terminate: true } : {}),
          ...(mode === "suspend" ? { suspendTurn: true as const } : {}),
          ...(mode === "staged" ? { nextUserContent: [{ type: "text" as const, text: "staged context" }] } : {}),
        }
      },
    }
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), subscriptionCandidate("github_copilot")],
      availability: fakeAvailability({}).availability,
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
      build: async (provider) => {
        if (provider === "chatgpt") {
          const operations: AnthropicOperations = {
            isBadRequestError: () => false,
            createStream: async () => {
              builds.push(provider)
              requests.push([])
              return {
                response: new Response(),
                data: {
                  controller: new AbortController(),
                  async *[Symbol.asyncIterator](): AsyncGenerator<RawMessageStreamEvent> {
                    yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } }
                    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }
                    yield { type: "content_block_stop", index: 0 }
                    yield { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } }
                    yield { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "signed thought" } }
                    yield { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "signature" } }
                    yield { type: "content_block_stop", index: 1 }
                    yield { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "executed", name, input: {}, caller: { type: "direct" } } }
                    yield { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } }
                    yield { type: "content_block_stop", index: 2 }
                    await completed.promise
                    throw new QuotaExhaustedError("cap")
                  },
                },
              }
            },
          }
          return createAnthropicAdapter(Redacted.make("test-fixture"), "claude-sonnet-4", {
              provider: "anthropic", family: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4",
              reasoning: true, toolCall: true, attachment: false, temperature: true,
              contextLimit: 200_000, outputLimit: 64_000, openWeights: false, cost: { input: 0, output: 0 },
              pricing: { status: "unavailable", reason: "missing-rate-card" },
              modalities: { input: ["text"], output: ["text"] },
            }, {
            accessProvider: provider,
            operations,
          })
        }
        return {
          ...fakeClient(provider, async function* () {}),
          async *streamWithTools(options) {
            builds.push(provider)
            requests.push(structuredClone(options.messages))
            yield { kind: "text_delta" as const, text: "finished", blockKey: "text" }
            yield { kind: "done" as const, stopReason: "end_turn" as const }
          },
        }
      },
    })
    const result = await runAgentLoop({
      client, tools: await fixedRequestToolSurface(new RequestToolMap([[name, tool]])),
      systemPrompt: () => stableSystemPrompt("test"), instruction: "work", executionCwd: tmpdir(), userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()),
      providerSessionKey: "test", promptCacheKey: "test", artifactScopeId: "test", retrievalSessionId: "test",
      persistence: { history: { append: (message) => { history.push(message) } } },
      seed: { kind: "fresh" }, onEvent: () => {}, flushCanonicalMessages: async () => {},
      ...(mode === "handoff" ? { handoff: { onContent: () => {} } } : {}),
    })
    expect(result).toEqual({ kind: mode === "suspend" ? "aborted" : "completed" })
    expect(executions).toBe(1)
    expect(builds).toEqual(mode === "staged" ? ["chatgpt", "github_copilot"] : ["chatgpt"])
    if (mode === "staged") {
      expect(requests[1]).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", incomplete: true }),
        expect.objectContaining({ kind: "toolResult", toolUseId: "executed" }),
        expect.objectContaining({ kind: "user", content: [{ type: "text", text: "staged context" }] }),
      ]))
      expect(history.filter((message) => message.kind === "toolResult")).toHaveLength(1)
      expect(history.filter((message) => message.kind === "user")).toHaveLength(2)
      const partial = history.find((message) => message.kind === "assistant")
      expect(partial).toMatchObject({ content: expect.arrayContaining([{ type: "thinking", thinking: "signed thought", signature: "signature" }]) })
    }
  })

  it("commits all partial evidence before exact settlement without a synthetic continuation", async () => {
    const order: string[] = []
    const history: ConversationMessage[] = []
    const tool: RuntimeTool = {
      name: "probe", action: "ui_meta", description: "probe", inputSchema: { type: "object" }, isConcurrencySafe: true,
      execute: async () => ({ content: "completed result", outcome: "ok" }),
    }
    const events: ProviderStreamEvent[] = [
      { kind: "text_delta", text: "visible partial", blockKey: "text:0" },
      { kind: "thinking_complete", thinking: "provider thought", signature: "signature" },
      { kind: "reasoning", id: "reasoning-1", encryptedContent: "ciphertext", blockKey: "reasoning:1" },
      { kind: "tool_use", toolCall: { id: "tool-1", name: "probe", input: {} } },
    ]
    const availability = fakeAvailability({}).availability
    const client = chain({
      candidates: ["anthropic_api"],
      availability: { ...availability, markQuotaExhausted: (candidate, reset) => {
        order.push("settle")
        return availability.markQuotaExhausted(candidate, reset)
      } },
      build: async () => ({ historyTarget: ownHistoryTarget, ...attempt, async *streamWithTools() {
        for (const event of events) yield event
        throw normalizeProviderAttemptFailure(new QuotaExhaustedError("cap"))
      } }),
    })

    await expect(runAgentLoop({
      client, tools: await fixedRequestToolSurface(new RequestToolMap([["probe", tool]])),
      systemPrompt: () => stableSystemPrompt("test"), instruction: "work", executionCwd: tmpdir(), userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()), providerSessionKey: "test", promptCacheKey: "test", artifactScopeId: "test",
      retrievalSessionId: "test",
      persistence: { history: { append: (message) => { history.push(message) } } },
      seed: { kind: "fresh" }, onEvent: () => {},
      requestAudit: {
        recordRequest: () => ({ requestId: "request-1", turn: 1 }),
        recordResponse: () => { order.push("audit") },
        recordStreamStarted: () => {}, recordStreamEvent: () => {}, recordStreamCompleted: () => {},
      },
      flushCanonicalMessages: async () => { order.push("flush") },
    })).rejects.toBeInstanceOf(AllCandidatesExhaustedError)
    expect(history.filter((message) => message.kind === "assistant")).toHaveLength(1)
    const assistant = history.find((message) => message.kind === "assistant")
    expect(assistant).toMatchObject({ kind: "assistant", incomplete: true })
    if (assistant?.kind !== "assistant" || !Array.isArray(assistant.content)) throw new Error("expected assistant blocks")
    expect(assistant.content).toEqual([
      { type: "text", text: "visible partial" },
      { type: "thinking", thinking: "provider thought", signature: "signature" },
      { type: "reasoning", id: "reasoning-1", encrypted_content: "ciphertext" },
      { type: "tool_use", id: "tool-1", name: "probe", input: {}, registrationId: "probe" },
    ])
    expect(history.some((message) => message.kind === "toolResult" && message.toolUseId === "tool-1")).toBe(true)
    expect(history.filter((message) => message.kind === "user").map((message) => message.content)).toEqual(["work"])
    expect(order.slice(-3)).toEqual(["flush", "audit", "settle"])
    expect(order.filter((step) => step === "settle")).toEqual(["settle"])
  })

  it("continues on the next provider without publishing a failure notice", async () => {
    const chatGptAttempt = { ...attempt, accessProvider: "chatgpt" } satisfies ServingAttempt
    const apiAttempt = { ...attempt, accessProvider: "openai_api" } satisfies ServingAttempt
    const history: ConversationMessage[] = []
    const notices: SessionNoticeOperation[] = []
    const servedBy: string[] = []
    const client = chain({
      availability: fakeAvailability({}).availability,
      build: async (provider) => {
        const servingAttempt = provider === "chatgpt" ? chatGptAttempt : apiAttempt
        return { historyTarget: ownHistoryTarget, ...servingAttempt, async *streamWithTools() {
        servedBy.push(servingAttempt.accessProvider)
        if (servingAttempt.accessProvider === "chatgpt") {
          throw normalizeProviderAttemptFailure(new QuotaExhaustedError("usage limit reached"))
        }
        yield { kind: "text_delta", text: "completed on api", blockKey: "text:0" }
        yield { kind: "done", stopReason: "end_turn" }
        } }
      },
    })

    const result = await runWithResilience(
      async ({ isRetry }) => ({ servedRequests: 0,
        durationMs: 0,
        terminal: await runAgentLoop({
          client,
          tools: await fixedRequestToolSurface(new RequestToolMap()),
          systemPrompt: () => stableSystemPrompt("test"),
          instruction: "work",
          executionCwd: tmpdir(),
          userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()),
          providerSessionKey: "test", promptCacheKey: "test",
          artifactScopeId: "test",
          retrievalSessionId: "test",
          persistence: { history: { append: (message) => { history.push(message) } } },
          seed: isRetry ? { kind: "resume", priorMessages: history } : { kind: "fresh" },
          onEvent: () => {},
          requestAudit: {
            recordRequest: ({ requestId, turn }) => ({ requestId, turn }),
            recordResponse: () => {},
            recordStreamStarted: () => {},
            recordStreamEvent: () => {},
            recordStreamCompleted: () => {},
          },
          flushCanonicalMessages: async () => {},
        }),
      }),
      {
        setConnectionState: () => {},
        pushSystemMessage: () => {},
        onNotice: (operation) => { notices.push(operation) },
      },
    )

    expect(result.terminal).toEqual({ kind: "completed" })
    expect(servedBy).toEqual(["chatgpt", "openai_api"])
    expect(notices.filter((operation) => operation.type === "upsert")).toEqual([])
    expect(history.some((message) => message.kind === "assistant" && Array.isArray(message.content) && message.content.some((block) => block.type === "text" && block.text === "completed on api"))).toBe(true)
  })

  it("does not append a provider-cap continuation after restart", async () => {
    const continuation = "Inspect the committed work, do not repeat completed actions, and finish the same logical turn."
    const history: ConversationMessage[] = [
      { kind: "user", content: "work" },
      { kind: "assistant", content: [{ type: "text", text: "partial" }], incomplete: true },
      { kind: "user", origin: "system", content: continuation },
    ]
    const client = withRequestAdmission({
      ...attempt,
      plannedAttempt: async () => attempt,
      async *streamWithTools() {
        yield { kind: "text_delta", text: "more partial evidence", blockKey: "text:0" }
        throw new QuotaExhaustedError("cap")
      },
    })

    await expect(runAgentLoop({
      client, tools: await fixedRequestToolSurface(new RequestToolMap()),
      systemPrompt: () => stableSystemPrompt("test"), instruction: null, executionCwd: tmpdir(), userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()), providerSessionKey: "test", promptCacheKey: "test", artifactScopeId: "test",
      retrievalSessionId: "test",
      persistence: { history: { append: (message) => { history.push(message) } } },
      seed: { kind: "resume", priorMessages: history }, onEvent: () => {},
      flushCanonicalMessages: async () => {},
    })).rejects.toThrow("cap")
    expect(history.filter((message) => message.kind === "user" && message.content === continuation)).toHaveLength(1)
  })

  it("does not redispatch a completed historical tool exchange after resume", async () => {
    let executions = 0
    let requested: ConversationMessage[] = []
    const tool: RuntimeTool = {
      name: "probe", action: "ui_meta", description: "probe", inputSchema: { type: "object" }, isConcurrencySafe: true,
      execute: async () => { executions += 1; return { content: "unexpected", outcome: "ok" } },
    }
    const history: ConversationMessage[] = [
      { kind: "user", content: "inspect the repository" },
      { kind: "assistant", content: [{ type: "tool_use", id: "historical-tool", name: "probe", input: {} }] },
      { kind: "toolResult", toolUseId: "historical-tool", content: [{ type: "text", text: "recorded result" }] },
      { kind: "user", content: "continue from the recorded result" },
    ]
    const client = withRequestAdmission({
      ...attempt,
      plannedAttempt: async () => attempt,
      async *streamWithTools(options) {
        requested = [...options.messages]
        throw new QuotaExhaustedError("cap")
      },
    })

    await expect(runAgentLoop({
      client, tools: await fixedRequestToolSurface(new RequestToolMap([["probe", tool]])),
      systemPrompt: () => stableSystemPrompt("test"), instruction: null, executionCwd: tmpdir(), userDataRoot: `${tmpdir()}/.test-account`, ...projectFolders(tmpdir()), providerSessionKey: "test", promptCacheKey: "test", artifactScopeId: "test",
      retrievalSessionId: "test",
      persistence: { history: { append: (message) => { history.push(message) } } },
      seed: { kind: "resume", priorMessages: history }, onEvent: () => {},
      flushCanonicalMessages: async () => {},
    })).rejects.toThrow("cap")
    expect(executions).toBe(0)
    expect(requested).toEqual([
      { kind: "user", content: "inspect the repository" },
      {
        kind: "assistant",
        content: [{
          type: "text",
          text: "Earlier operation historical-tool: A prior operation used a tool contract that is not available in this request. The incompatible invocation is omitted.",
        }],
      },
      {
        kind: "user",
        origin: "system",
        content: [
          { type: "text", text: "Earlier operation historical-tool result:" },
          { type: "text", text: "recorded result" },
        ],
      },
      { kind: "user", content: "continue from the recorded result" },
    ])
  })
})
