import { afterEach, describe, expect, it } from "bun:test"

import { EventBus } from "../../../../src/infra/substrate/events/event-bus"
import { AllCandidatesExhaustedError } from "../../../../src/orchestration/agent-runtime/llm/errors"
import type { StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createChatSession } from "../../../../src/orchestration/chat/session"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types"
import type { ConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer"
import type { ResolvedRoles } from "../../../../src/orchestration/config/roles"
import { newTestRunner } from "../../../helpers/agent-runner"
import { asModelClient } from "../agent-runtime/_model-client"
import { captureBlocks, createTestChatSessionDeps, makeMemoryTreeWriter } from "./_chat-session-agent-runtime-fixtures"

function completedTree(
  onRecord?: (input: { tokensBefore: number; measureTokensAfter(messages: readonly ConversationMessage[]): number }) => void,
) {
  const base = makeMemoryTreeWriter()
  const buildOptions: Array<{ allowAssistantTail?: boolean } | undefined> = []
  const treeWriter: ConversationTreeWriterController = {
    ...base,
    async buildContext(options) {
      buildOptions.push(options)
      const context = await base.buildContext(options)
      if (context.messages.at(-1)?.kind === "assistant" && options?.allowAssistantTail !== true) {
        throw new Error("assistant tail requires preparatory context")
      }
      return context
    },
    async recordCompaction(input) {
      onRecord?.(input)
      return base.recordCompaction(input)
    },
  }
  return { treeWriter, buildOptions }
}

describe("idle chat compaction", () => {
  let session: ChatRunner | null = null

  afterEach(async () => {
    await session?.dispose()
    session = null
  })

  it("runs one checkpoint, resets context, and parks again", async () => {
    let record: { tokensBefore: number; measureTokensAfter(messages: readonly ConversationMessage[]): number } | undefined
    const { treeWriter, buildOptions } = completedTree((input) => { record = input })
    await treeWriter.commitUserTurn("finished request")
    treeWriter.beginTurn()
    treeWriter.recordCanonicalMessage({ kind: "assistant", content: "finished response" })
    await treeWriter.endTurn()

    const requests: Array<{ model: string; messages: ConversationMessage[] }> = []
    // The activity that clients show, in order, with the checkpoint request among its changes.
    const activity: string[] = []
    const view = captureBlocks((patch) => { if (patch.runnerState !== undefined && patch.runnerState !== activity.at(-1)) activity.push(patch.runnerState) })
    const createClient = async (model: string) => asModelClient({
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model,
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: false,
      priceFor() { return { status: "unavailable", reason: "missing-rate-card" } as const },
      async *streamWithTools(options: StreamOptions) {
        requests.push({ model, messages: [...options.messages] })
        activity.push("request")
        yield { kind: "tool_use", toolCall: { id: "save", name: "checkpoint_replace", input: { section: "currentState", value: "durable checkpoint" } } } as const
        yield { kind: "done", stopReason: "tool_use" } as const
      },
    })
    const roles: ResolvedRoles = new Map([
      ["chat", { roleId: "chat", model: "main-model", effort: "high" }],
    ])
    const eventBus = new EventBus()
    const events: string[] = []
    const errors: string[] = []
    const compactionStarted = Promise.withResolvers<void>()
    const compactedTurnParked = Promise.withResolvers<void>()
    const parkedBeforeCompaction = Promise.withResolvers<void>()
    const operationFailed = Promise.withResolvers<void>()
    const runnerEnded = Promise.withResolvers<Awaited<ReturnType<typeof newTestRunner>["done"]>>()
    let sawCompaction = false
    eventBus.subscribeToType("agent.compaction.started", () => {
      events.push("compaction")
      sawCompaction = true
      compactionStarted.resolve()
    })
    eventBus.subscribeToType("agent.turn.parked", () => {
      events.push("parked")
      if (sawCompaction) compactedTurnParked.resolve()
      else parkedBeforeCompaction.resolve()
    })

    session = await createChatSession({ onError: (error) => {
      errors.push(error)
      operationFailed.resolve()
    }, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "idle-compact",
      treeWriter,
      eventBus,
      updateEntry: view.updateEntry,
      hasPriorBlocks: true,
      resolveRoles: async () => roles,
      createAgent: (options) => {
        const runner = newTestRunner(options, createClient)
        void runner.done.then(runnerEnded.resolve)
        return runner
      },
    }))

    expect(await session.compact()).toBe(true)
    const compactionResult = await Promise.race([
      compactionStarted.promise.then(() => "started" as const),
      operationFailed.promise.then(() => "failed" as const),
      parkedBeforeCompaction.promise.then(() => "parked-before-compaction" as const),
      runnerEnded.promise.then((result) => ({ kind: "runner-ended" as const, result })),
    ])
    if (compactionResult !== "started") {
      throw new Error(JSON.stringify({ compactionResult, events, errors, buildOptions, models: requests.map(({ model }) => model) }))
    }
    const parkResult = await Promise.race([
      compactedTurnParked.promise.then(() => "parked" as const),
      operationFailed.promise.then(() => "failed" as const),
    ])
    if (parkResult === "failed") {
      throw new Error(JSON.stringify({ events, errors, buildOptions, models: requests.map(({ model }) => model) }))
    }
    expect(errors).toEqual([])
    expect(activity).toEqual(["streaming", "request", "idle"])

    expect(requests.map(({ model }) => model)).toEqual(["main-model"])
    expect(requests[0]?.messages.at(-1)?.content).toContain("Save the checkpoint now:")
    expect(record?.tokensBefore).toBeGreaterThan(0)
    expect(record?.measureTokensAfter).toEqual(expect.any(Function))
    expect(buildOptions[0]).toEqual({ allowAssistantTail: true })
  })

  /** A chat whose last turn was answered. Each client build runs `refuse`, which can throw as a route without a usable key does. */
  async function answeredChat(refuse: () => void) {
    const { treeWriter } = completedTree()
    await treeWriter.commitUserTurn("finished request")
    await treeWriter.recordCanonicalMessage({ kind: "assistant", content: "finished response" })
    const view = captureBlocks()
    const eventBus = new EventBus()
    const compacted = Promise.withResolvers<void>()
    eventBus.subscribeToType("agent.compaction.completed", () => { compacted.resolve() })
    let requests = 0
    const chat = createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "refused-compact", treeWriter, eventBus, updateEntry: view.updateEntry, hasPriorBlocks: true,
      createAgent: (options) => newTestRunner(options, async () => {
        refuse()
        return asModelClient({
          accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor() { return { status: "unavailable", reason: "missing-rate-card" } as const },
          async *streamWithTools() {
            requests += 1
            yield { kind: "tool_use", toolCall: { id: "save", name: "checkpoint_replace", input: { section: "currentState", value: "saved" } } } as const
            yield { kind: "done", stopReason: "tool_use" } as const
          },
        })
      }),
    }))
    session = chat
    const failures = () => view.blocks().flatMap((block) => block.kind === "system" && block.level === "error" ? [block.message] : [])
    return { chat, compacted: compacted.promise, failures, requests: () => requests }
  }

  it("states only why the model cannot serve a compaction, and compacts when the person asks again", async () => {
    let refused = true
    const { chat, compacted, failures, requests } = await answeredChat(() => {
      if (refused) throw new AllCandidatesExhaustedError({ message: "The key is not available.", recovery: { kind: "none" } })
    })
    expect(await chat.compact()).toBe(true)
    const deadline = Date.now() + 5_000
    while (failures().length === 0 && Date.now() < deadline) await Bun.sleep(2)
    await Bun.sleep(30)
    expect(failures()).toHaveLength(1)
    expect(failures()[0]).toContain("The key is not available.")

    refused = false
    expect(await chat.compact()).toBe(true)
    await compacted
    expect(requests()).toBe(1)
    expect(failures()).toHaveLength(1)
  })

  it("compacts once the capacity that it waited for returns", async () => {
    let builds = 0
    const { chat, compacted, failures } = await answeredChat(() => {
      builds += 1
      if (builds === 1) throw new AllCandidatesExhaustedError({ message: "No account can serve.", recovery: { kind: "at", atMs: Date.now() + 5, hold: { kind: "recheck" } } })
    })
    expect(await chat.compact()).toBe(true)
    const outcome = await Promise.race([compacted.then(() => "compacted"), (async () => {
      const deadline = Date.now() + 5_000
      while (failures().length === 0 && Date.now() < deadline) await Bun.sleep(2)
      return failures()
    })()])
    expect(outcome).toBe("compacted")
  })

  it("compacts, and requests nothing more, when a parked loop meets missing capacity on its compaction", async () => {
    const eventBus = new EventBus()
    const parks: number[] = []
    let requests = 0
    const compactions: number[] = []
    eventBus.subscribeToType("agent.turn.parked", () => { parks.push(requests) })
    eventBus.subscribeToType("agent.compaction.completed", () => { compactions.push(requests) })
    const chat = createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "parked-compact", eventBus,
      createAgent: (options) => newTestRunner(options, async () => asModelClient({
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        priceFor() { return { status: "unavailable", reason: "missing-rate-card" } as const },
        async *streamWithTools() {
          requests += 1
          if (requests === 2) throw new AllCandidatesExhaustedError({ message: "No account can serve.", recovery: { kind: "at", atMs: Date.now() + 5, hold: { kind: "recheck" } } })
          if (requests === 3) {
            yield { kind: "tool_use", toolCall: { id: "save", name: "checkpoint_replace", input: { section: "currentState", value: "saved" } } } as const
            yield { kind: "done", stopReason: "tool_use" } as const
            return
          }
          yield { kind: "text_delta", text: "Answered.", blockKey: "b0" } as const
          yield { kind: "done", stopReason: "end_turn" } as const
        },
      })),
    }))
    session = chat
    const parked = async (count: number) => {
      const deadline = Date.now() + 5_000
      while (parks.length < count && Date.now() < deadline) await Bun.sleep(2)
    }
    await chat.send("answer this")
    await parked(1)
    expect(await chat.compact()).toBe(true)
    await parked(2)
    // The answer, the refused checkpoint request, and the one that saved: no request follows the compaction.
    expect({ parks, compactions }).toEqual({ parks: [1, 3], compactions: [3] })
  })

  it("does not request a model for an empty session", async () => {
    let requests = 0
    session = await createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
      sessionId: "empty-idle-compact",
      createAgent: (options) => newTestRunner(options, async () => asModelClient({
        accessProvider: "anthropic_api",
        modelFamily: "anthropic",
        model: "test",
        contextLimit: 100_000,
        outputLimit: 8_000,
        supportsReasoning: false,
        priceFor() { return { status: "unavailable", reason: "missing-rate-card" } as const },
        async *streamWithTools() {
          requests += 1
          yield { kind: "done", stopReason: "end_turn" } as const
        },
      })),
    }))

    expect(await session.compact()).toBe(true)
    await Bun.sleep(20)
    expect(requests).toBe(0)
  })
})
