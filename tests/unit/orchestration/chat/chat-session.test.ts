import { describe, expect, it } from "bun:test"
import { createChatSession } from "../../../../src/orchestration/chat/session.js"
import { ChatTurnMailbox } from "../../../../src/orchestration/chat/turn-mailbox.js"
import { ChatSessionState } from "../../../../src/orchestration/chat/types.js"
import { capabilityAccessHolding } from "../agent-runtime/tools/_fixtures"
import type { Agent, AgentFactory, AgentOptions, AgentRunResult } from "../../../../src/orchestration/agent-runtime/types.js"
import type { ResolvedRoles } from "../../../../src/orchestration/config/roles.js"
import { captureBlocks, createTestChatSessionDeps } from "./_chat-session-agent-runtime-fixtures"
import { createNestedToolFactPublisher } from "../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { readDefinition } from "../../../../src/orchestration/agent-runtime/tools/read/read.js"
import { committingFactWriter, nestedContext } from "../agent-runtime/tools/dispatch/_nested-tool-dispatch-fixtures.js"
import { countStateRequests } from "../../../helpers/state-requests.js"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"

describe("ChatTurnMailbox.enqueueNextTurn", () => {
  it("batches text and attachments without merging messages that have dispatch IDs", () => {
    const mailbox = new ChatTurnMailbox()
    mailbox.enqueueNextTurn({ text: "look [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "abc" }] })
    mailbox.enqueueNextTurn("then respond")
    mailbox.enqueueNextTurn({ text: "hello", dispatchIds: ["entry-1"] })
    mailbox.enqueueNextTurn({ text: "world", dispatchIds: ["entry-2"] })

    expect(mailbox.drainPending()).toEqual({
      kind: "message",
      text: "look [Image #1]\n\nthen respond",
      origin: "human",
      attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "abc" }],
    })
    expect(mailbox.drainPending()).toMatchObject({ text: "hello", dispatchIds: ["entry-1"] })
    expect(mailbox.drainPending()).toMatchObject({ text: "world", dispatchIds: ["entry-2"] })
    expect(mailbox.drainPending()).toBeNull()
  })

  it("recalls the latest queued user message without removing earlier input", () => {
    const mailbox = new ChatTurnMailbox()
    const image = { marker: "[Image #1]", mediaType: "image/png", data: "abc" }
    mailbox.enqueueNextTurn({ text: "first", submissionIds: ["first-1"] })
    mailbox.enqueueSilentSystem("background")
    mailbox.enqueueNextTurn({ text: "second [Image #1]", attachments: [image], submissionIds: ["second-1"] })
    mailbox.enqueueNextTurn({ text: "from a peer", producer: { kind: "session", sessionId: "peer", conversationId: "peer-conversation", toolUseId: "peer-message", hop: 0, envelope: { name: "Peer", relation: "other", waits: false } } })

    expect(mailbox.withdrawHuman()?.input).toEqual({ text: "second [Image #1]", attachments: [image], submissionIds: ["second-1"] })
    expect(mailbox.drainUserMessages()).toEqual([{ text: "first", submissionIds: ["first-1"] }])
    expect(mailbox.drainPending()).toEqual({ kind: "message", text: "background", origin: "silent-system" })
    expect(mailbox.drainPending()).toMatchObject({ text: "from a peer" })
  })

  it("restores a withdrawn message in send order, wakes a parked wait, and never counts it as new input", async () => {
    const mailbox = new ChatTurnMailbox()
    mailbox.enqueueNextTurn({ text: "drained", dispatchIds: ["a"] })
    mailbox.enqueueNextTurn({ text: "withdrawn", dispatchIds: ["b"] })
    const withdrawal = mailbox.withdrawHuman()
    expect(mailbox.drainPending()).toMatchObject({ text: "drained" })
    mailbox.enqueueNextTurn({ text: "sent meanwhile", dispatchIds: ["c"] })
    withdrawal?.restore()
    expect(mailbox.drainPending()).toMatchObject({ text: "withdrawn" })
    expect(mailbox.drainPending()).toMatchObject({ text: "sent meanwhile" })

    mailbox.enqueueNextTurn({ text: "kept", dispatchIds: ["d"] })
    const parked = mailbox.withdrawHuman()
    const observed = mailbox.observeUserInput()
    expect(mailbox.parked).toBe(false)
    const wake = mailbox.prepareWaitForInput().commit()
    expect(mailbox.parked).toBe(true)
    parked?.restore()
    expect(observed()).toBe(false)
    await expect(wake).resolves.toEqual({ kind: "message", text: "kept", origin: "human", dispatchIds: ["d"] })
    expect(mailbox.parked).toBe(false)
    mailbox.enqueueNextTurn("new")
    expect(observed()).toBe(true)
  })

  it("abort cancels the parked wait but the next wait delivers queued input even with the aborted signal", async () => {
    const mailbox = new ChatTurnMailbox()
    const controller = new AbortController()
    const promise = mailbox.prepareWaitForInput(controller.signal).commit()
    controller.abort()
    mailbox.enqueueNextTurn("arrived after abort")

    await expect(promise).resolves.toBeNull()
    const wait = await mailbox.prepareWaitForInput(controller.signal).commit()
    expect(wait).toEqual({ kind: "message", text: "arrived after abort", origin: "human" })
  })

  it("compact requests wake prepared input without becoming user text", async () => {
    const mailbox = new ChatTurnMailbox()
    const promise = mailbox.prepareWaitForInput().commit()
    mailbox.enqueueCompact()
    await expect(promise).resolves.toEqual({ kind: "compact" })
  })
})

describe("ChatSessionState providerConversationId", () => {
  it("reports only changes to the initial provider ID and accepts a new ID after clearing", () => {
    const state = new ChatSessionState("initial", () => {})
    expect(state.providerConversationId).toBe("initial")
    expect(state.captureProviderConversationId("initial")).toBe(false)
    state.clearProviderConversationId()
    expect(state.providerConversationId).toBeNull()
    // Capture works again after clear (prompt-too-long flow).
    expect(state.captureProviderConversationId("new-id")).toBe(true)
    expect(state.providerConversationId).toBe("new-id")
    expect(state.captureProviderConversationId("new-id")).toBe(false)
  })
})

describe("chat runner reflect contract", () => {
  // learn() reports whether a learning review is hosted: the
  // boolean is produced where the knowledge lives (the lifecycle's
  // learningReview presence) and forwarded unchanged through every layer.
  it("returns false when the session hosts no review", async () => {
    const session = await createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "chat-reflect-none",
      createAgent: () => { throw new Error("reflect must not spawn a runner without a review") },
    }))
    expect(session.learn?.()).toBe(false)
    await session.dispose()
  })

  it("returns true when a learning review is hosted", async () => {
    const session = await createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "chat-reflect-hosted",
      // The review spawn is a best-effort background side effect; reflect's
      // return value must not wait on it. The stub throwing proves the
      // boolean comes from the hosted-review check, not the spawn outcome.
      createAgent: () => { throw new Error("review spawn is asynchronous best-effort") },
      reviewConfig: { memory: { review_interval_turns: 0 }, skills: { notifications: "off", review_interval_iterations: 0, stale_after_days: 30, archive_after_days: 90 } },
      capabilityAccess: capabilityAccessHolding(["learning"]),
    }))
    expect(session.learn?.()).toBe(true)
    await session.dispose()
  })
})

describe("chat title from the first message", () => {
  it("titles a chat that a slash command starts from the command, once", async () => {
    const createAgent: AgentFactory = (): Agent => ({
      done: Promise.resolve<AgentRunResult>({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }),
      send() {},
      abort() {},
    })
    const titles: Array<{ label: string; shortLabel: string }> = []
    const session = await createChatSession(
      { onError: () => {}, onEnded: () => {} },
      createTestChatSessionDeps({ sessionId: "chat-command-title", createAgent, onSessionName: (title) => { titles.push(title) } }),
    )

    const method = { text: "# Skill: experiment-charter\nBuild an approved charter.\n\nARGUMENTS: reduce test suite wall time", invocation: { label: "/experiment design", args: "reduce test suite wall time" } }
    expect(session.requestWithContext(method, "backlog")).toBe(true)
    expect(session.deliverCommitted("a later message")).toBe(true)

    expect(titles.map((title) => title.label)).toEqual(["/experiment design reduce test suite wall time"])
    await session.dispose()
  })

  it("keeps the quick title without starting a title model for headless chat", async () => {
    const purposes: string[] = []
    const createAgent: AgentFactory = (options: AgentOptions): Agent => {
      purposes.push(options.purpose.kind)
      return {
        done: Promise.resolve<AgentRunResult>({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }),
        send() {},
        abort() {},
      }
    }
    const titles: Array<{ label: string; shortLabel: string }> = []
    const session = await createChatSession(
      { onError: () => {}, onEnded: () => {} },
      createTestChatSessionDeps({
        sessionId: "chat-title-headless",
        createAgent,
        resolveRoles: async (): Promise<ResolvedRoles> => new Map([
          ["chat", { roleId: "chat", model: "chat-model", effort: "medium" }],
          ["title-generation", { roleId: "title-generation", model: "title-model", effort: "low" }],
        ]),
        headless: true,
        onSessionName: (title) => { titles.push(title) },
      }),
    )

    expect(session.deliverCommitted("fix the failing build in the parser")).toBe(true)
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    expect(titles).toEqual([{ label: "fix the failing build in the parser", shortLabel: "Fix The" }])
    expect(purposes).not.toContain("session-title")
    await session.dispose()
  })
})

describe("chat title environment refresh", () => {
  it("uses the title role and retries it after environment refresh", async () => {
    const refresh = Promise.withResolvers<void>()
    const initialTitleAttemptsSettled = Promise.withResolvers<void>()
    const generatedTitle = Promise.withResolvers<void>()
    let model = "blocked-title-model"
    let titleAttempts = 0
    const titleModels: Array<string | undefined> = []
    const createAgent: AgentFactory = (options: AgentOptions): Agent => {
      if (options.purpose.kind !== "session-title") {
        return {
          done: Promise.resolve<AgentRunResult>({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }),
          send() {},
          abort() {},
        }
      }
      titleAttempts++
      titleModels.push(options.model)
      if (titleAttempts === 1) initialTitleAttemptsSettled.resolve()
      const succeeds = titleAttempts === 2
      if (succeeds) {
        options.onEvent({
          type: "model.assistant_message.recorded",
          data: { message: { content: [{ type: "text", text: "TITLE: Refreshed Title\nSHORT: Refreshed" }] } },
        })
      }
      return {
        done: Promise.resolve<AgentRunResult>({ servedRequests: 0,
          durationMs: 0,
          terminal: succeeds
            ? { kind: "completed" }
            : { kind: "api_error", message: "Authentication requires attention", recovery: { kind: "none" } },
        }),
        send() {},
        abort() {},
      }
    }
    const resolveRoles = async (): Promise<ResolvedRoles> => new Map([
      ["chat", { roleId: "chat", model: "chat-model", effort: "medium" }],
      ["title-generation", {
        roleId: "title-generation",
        model,
        effort: "high",
        providerOptions: { openai: { service_tier: "priority" } },
      }],
    ])
    const titles: Array<{ label: string; shortLabel: string }> = []
    const session = await createChatSession(
      { onError: () => {}, onEnded: () => {} },
      createTestChatSessionDeps({
        sessionId: "chat-title-refresh",
        createAgent,
        resolveRoles,
        onSessionName: (title) => {
          titles.push(title)
          if (titles.length === 2) generatedTitle.resolve()
        },
        refreshEnvironment: async () => { await refresh.promise },
      }),
    )

    expect(session.deliverCommitted("name this chat")).toBe(true)
    await initialTitleAttemptsSettled.promise
    const refreshing = session.refreshDeps?.()
    await Promise.resolve()
    expect(titleAttempts).toBe(1)

    model = "recovered-title-model"
    refresh.resolve()
    await refreshing
    await generatedTitle.promise

    expect(titleModels).toEqual(["blocked-title-model", "recovered-title-model"])
    expect(titles).toEqual([
      { label: "name this chat", shortLabel: "Name This" },
      { label: "Refreshed Title", shortLabel: "Refreshed" },
    ])
    await session.dispose()
  })
})

describe("chat title and a person's interrupt", () => {
  it("stops the title request in flight, and the next message asks for a title again", async () => {
    const titles: Array<{ label: string; shortLabel: string }> = []
    const titleRequests: { readonly options: AgentOptions; aborted: boolean }[] = []
    const requested = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const generated = Promise.withResolvers<void>()
    const createAgent: AgentFactory = (options: AgentOptions): Agent => {
      const done = Promise.withResolvers<AgentRunResult>()
      const end = (kind: "completed" | "aborted") => { done.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind } }) }
      if (options.purpose.kind !== "session-title") return { done: done.promise, send() {}, abort() { end("aborted") }, interruptGeneration() { end("aborted"); return true } }
      const request = { options, aborted: false }
      titleRequests.push(request)
      return {
        done: done.promise,
        send() {
          requested[titleRequests.length - 1]?.resolve()
          if (titleRequests.length === 1) return
          options.onEvent({ type: "model.assistant_message.recorded", data: { message: { content: [{ type: "text", text: "TITLE: Parser Build\nSHORT: Parser" }] } } })
          end("completed")
        },
        abort() { request.aborted = true; end("aborted") },
      }
    }
    const session = createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "chat-title-interrupt",
      createAgent,
      resolveRoles: async (): Promise<ResolvedRoles> => new Map([
        ["chat", { roleId: "chat", model: "chat-model", effort: "medium" }],
        ["title-generation", { roleId: "title-generation", model: "title-model", effort: "low" }],
      ]),
      onSessionName: (title) => { titles.push(title); if (titles.length === 2) generated.resolve() },
    }))
    try {
      expect(session.deliverCommitted("fix the failing build in the parser")).toBe(true)
      await requested[0]!.promise
      expect(titleRequests[0]?.options.conversation).toMatchObject({ requestAccounting: { owner: { kind: "session", sessionId: "chat-title-interrupt" } } })

      expect(session.interrupt()).toBe(true)
      await session.awaitTurnSettlement()
      expect(titleRequests.map(({ aborted }) => aborted)).toEqual([true])
      expect(titles.map(({ label }) => label)).toEqual(["fix the failing build in the parser"])

      expect(session.deliverCommitted("try again")).toBe(true)
      await generated.promise
      expect(titleRequests).toHaveLength(2)
      expect(titleRequests[1]?.options.conversation).toMatchObject({ priorMessages: [{ content: "fix the failing build in the parser" }] })
      expect(titles.at(-1)).toEqual({ label: "Parser Build", shortLabel: "Parser" })
    } finally {
      await session.dispose()
    }
  })
})

it("shows each chat script call and tracks its execution without rereading committed content", async () => {
  const executions: StoredFact[] = []
  const started = Promise.withResolvers<AgentOptions>()
  const done = Promise.withResolvers<AgentRunResult>()
  const view = captureBlocks()
  const deps = createTestChatSessionDeps({
    sessionId: "session", updateEntry: view.updateEntry,
    createAgent: (options) => ({ send() { started.resolve(options) }, abort() {}, done: done.promise }),
  })
  const reads = countStateRequests(deps.infra.eventStore)
  const session = createChatSession({ onError: () => {}, onEnded: () => {} }, {
    ...deps,
    infra: {
      ...deps.infra, eventStore: reads.reader, sessionEventWriter: committingFactWriter([]),
      toolExecutionStore: { ...deps.infra.toolExecutionStore, applyStoredFact: async (fact) => { executions.push(fact) } },
    },
  })
  try {
    expect(session.requestWithContext("run the script", "backlog")).toBe(true)
    const options = await started.promise
    const scripted = createNestedToolFactPublisher({ ...nestedContext(), sessionEventWriter: options.sessionEventWriter })
    const meta = { parentToolUseId: "chat-code", modelRequestId: "chat-request" }
    const results = ["short", "line\n".repeat(1_000), "last\n".repeat(2_000)]
    reads.take()
    for (const [index, content] of results.entries()) {
      const call = { id: `chat-code#${index + 1}`, name: "read", input: { path: `sample-${index}.txt` } }
      await scripted.input(call, readDefinition, meta)
      await scripted.result(call, { content, outcome: "ok" }, meta)
      expect(reads.take().filter((request) => request.method === "contentFor")).toHaveLength(0)
    }
    done.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await session.awaitTurnSettlement()
    expect(view.blocks().flatMap((block) => block.kind === "tool" ? [block.content] : [])).toEqual(results)
    expect(executions.filter((fact) => fact.type === "tool.input.completed")).toHaveLength(results.length)
    expect(executions.filter((fact) => fact.type === "tool.result.recorded").map((fact) => fact.payload.content)).toEqual(results)
  } finally {
    done.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "aborted" } })
    await session.dispose()
  }
})
