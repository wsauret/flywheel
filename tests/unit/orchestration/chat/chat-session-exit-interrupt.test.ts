import { afterEach, describe, expect, it } from "bun:test"
import { EventBus } from "../../../../src/infra/substrate/events/event-bus"
import type { PausedBy } from "../../../../src/infra/substrate/events/output-blocks"
import { createChatSession } from "../../../../src/orchestration/chat/session"
import type { ChatSessionDeps } from "../../../../src/orchestration/chat/types"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types"
import type { StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types"
import type { RuntimeInterruption } from "../../../../src/orchestration/session/conversation/turn-end-record"
import type { SessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { newTestRunner } from "../../../helpers/agent-runner.js"
import { asModelClient } from "../agent-runtime/_model-client"
import { captureBlocks, createSessionFactWriter, createTestChatSessionDeps, makeMemoryTreeWriter } from "./_chat-session-agent-runtime-fixtures"

const ASK_ID = "ask-1"

type FirstReply = "asks" | "answers" | "streams" | "silent"

/** A chat whose first turn asks a question and waits on the person, with
 *  every durable write it makes recorded in order. */
async function askingChat(log: string[], updateEntry?: ChatSessionDeps["updateEntry"]): Promise<ChatRunner> {
  const session = await scriptedChat(log, "asks", updateEntry)
  const deadline = Date.now() + 2_000
  while (!log.includes("agent_input.requested") && Date.now() < deadline) await Bun.sleep(5)
  expect(log).toContain("agent_input.requested")
  return session
}

/** A chat whose first turn answers and parks, its turn finished. */
async function answeredChat(log: string[]): Promise<ChatRunner> {
  const session = await scriptedChat(log, "answers")
  const deadline = Date.now() + 2_000
  while (!log.includes("turn-parked") && Date.now() < deadline) await Bun.sleep(5)
  expect(log).toContain("turn-parked")
  return session
}

/** A chat whose first turn streams until it is cut. */
async function streamingChat(log: string[], updateEntry: ChatSessionDeps["updateEntry"], refusesTurnEnd = false): Promise<ChatRunner> {
  const session = await scriptedChat(log, "streams", updateEntry, refusesTurnEnd)
  const deadline = Date.now() + 2_000
  while (!log.includes("streaming") && Date.now() < deadline) await Bun.sleep(5)
  expect(log).toContain("streaming")
  return session
}

/** A chat whose first reply says nothing, so its turn's logical end is
 *  followed by the request of the reply nudge, which streams until it is cut. */
async function nudgingChat(log: string[]): Promise<ChatRunner> {
  const session = await scriptedChat(log, "silent")
  const deadline = Date.now() + 2_000
  while (!log.includes("nudge-streaming") && Date.now() < deadline) await Bun.sleep(5)
  expect(log).toContain("nudge-streaming")
  return session
}

async function scriptedChat(log: string[], first: FirstReply, updateEntry?: ChatSessionDeps["updateEntry"], refusesTurnEnd = false): Promise<ChatRunner> {
  const sessionId = "asking-chat"
  const facts = createSessionFactWriter(sessionId)
  const sessionEventWriter: SessionFactWriter = {
    ...facts,
    openInterruptWindow: (saved) => {
      log.push("window:opened")
      const end = (): void => { log.push("window:ended") }
      void saved.then(end, end)
    },
    record: async (fact, contentRows, inFlight) => {
      log.push(fact.type === "agent_input.withdrawn" ? `withdrawn:${JSON.stringify(fact.payload)}` : fact.type)
      return facts.record(fact, contentRows, inFlight)
    },
  }
  const treeWriter = makeMemoryTreeWriter()
  let requests = 0
  const createClient = async () => asModelClient({
    accessProvider: "anthropic_api",
    modelFamily: "anthropic",
    model: "test",
    contextLimit: 100_000,
    outputLimit: 8_000,
    supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(options: StreamOptions) {
      const request = requests++
      if (first === "silent" && request === 1) {
        log.push("nudge-streaming")
        await new Promise<void>((resolve) => { options.signal?.addEventListener("abort", () => resolve(), { once: true }) })
        return
      }
      // Only the first request asks; any later one would mean the question
      // did not park the turn, and waits to be cut rather than spinning.
      if (request > 0) {
        log.push("unexpected-request")
        await new Promise<void>((resolve) => { options.signal?.addEventListener("abort", () => resolve(), { once: true }) })
        return
      }
      if (first === "streams") {
        yield { kind: "text_delta", text: "Working.", blockKey: "b0" } as const
        log.push("streaming")
        await new Promise<void>((resolve) => { options.signal?.addEventListener("abort", () => resolve(), { once: true }) })
        return
      }
      if (first === "silent") {
        yield { kind: "done", stopReason: "end_turn" } as const
        return
      }
      if (first === "answers") {
        yield { kind: "text_delta", text: "Done.", blockKey: "b0" } as const
        yield { kind: "done", stopReason: "end_turn" } as const
        return
      }
      yield { kind: "text_delta", text: "One decision is needed.", blockKey: "b0" } as const
      yield { kind: "tool_use", toolCall: { id: ASK_ID, name: "ask_user", input: { context: "One decision is needed before this continues.", question: "Proceed?", header: "Go", options: [{ label: "Yes" }, { label: "No" }] } } } as const
      yield { kind: "done", stopReason: "tool_use" } as const
    },
  })
  const defaults = createTestChatSessionDeps({ sessionId, createAgent: () => { throw new Error("replaced below") } })
  const eventBus = new EventBus()
  eventBus.subscribeToType("agent.turn.parked", () => { log.push("turn-parked") }, { deliveryClass: "ui", label: "test-turn-parked" })
  const session = await createChatSession({ onError: () => {}, onEnded: () => {} }, createTestChatSessionDeps({
    sessionId,
    createAgent: (options) => newTestRunner(options, createClient),
    eventBus,
    ...(updateEntry ? { updateEntry } : {}),
    infra: { ...defaults.infra, sessionEventWriter },
    treeWriter: {
      ...treeWriter,
      async commitTurnEnd(by: PausedBy) {
        log.push(`turn-end:${by}`)
        if (refusesTurnEnd) throw new Error("the store refused the turn end")
        return treeWriter.commitTurnEnd(by)
      },
    },
  }))
  void session.send(first === "asks" ? "Ask me before continuing" : "Answer and stop")
  return session
}

describe("a chat turn parked on a question", () => {
  let session: ChatRunner | null = null
  afterEach(async () => {
    await session?.dispose()
    session = null
  })

  it("keeps a person's interrupt through an exit without recording over it", async () => {
    const log: string[] = []
    const blocks = captureBlocks()
    session = await askingChat(log, blocks.updateEntry)
    expect(session.interrupt()).toBe(true)
    session.prepareForShutdown("exit")
    await session.dispose()
    session = null
    expect(log).not.toContain("turn-end:exit")
    expect(blocks.blocks()).toContainEqual(expect.objectContaining({ kind: "system", message: "Interrupted" }))
  })

  it.each(["exit", "runtime"] as const)("keeps its question through a stop as %s, for the person to answer after the restart", async (by) => {
    const log: string[] = []
    const blocks = captureBlocks()
    session = await askingChat(log, blocks.updateEntry)
    expect(session.holdsRunningTurn()).toBe(false)
    session.prepareForShutdown(by)
    await session.dispose()
    session = null
    expect(log.some((entry) => entry.startsWith("withdrawn:"))).toBe(false)
    expect(log).not.toContain("agent_input.cancelled")
    expect(log).not.toContain("agent_input.answered")
    expect(log.filter((entry) => entry.startsWith("turn-end:"))).toEqual([])
    const question = blocks.blocks().find((block) => block.kind === "question" && block.toolUseId === ASK_ID)
    expect(question).toBeDefined()
    expect(question).not.toHaveProperty("answers")
    expect(question).not.toHaveProperty("cancelled")
    expect(blocks.blocks().filter((block) => block.kind === "system" && block.message.startsWith("Interrupted"))).toEqual([])
  })
})

describe("a chat whose turn has answered", () => {
  it("gets nothing written by an ordinary stop: no turn end, no interrupt", async () => {
    const log: string[] = []
    const session = await answeredChat(log)
    session.prepareForShutdown("runtime")
    await session.dispose()
    expect(log.filter((entry) => entry.startsWith("turn-end:"))).toEqual([])
    expect(log).not.toContain("unexpected-request")
  })
})

describe("a chat whose silent reply drew the reply nudge", () => {
  let session: ChatRunner | null = null
  afterEach(async () => {
    await session?.dispose()
    session = null
  })

  // The turn's logical end is reported before the nudge's request, so only
  // the runner can say that the turn still runs.
  it("holds its running turn while the nudge streams, then records the exit cut", async () => {
    const log: string[] = []
    session = await nudgingChat(log)
    expect(session.holdsRunningTurn()).toBe(true)
    session.prepareForShutdown("exit")
    await session.dispose()
    expect(session.holdsRunningTurn()).toBe(false)
    session = null
    expect(log.filter((entry) => entry.startsWith("turn-end:"))).toEqual(["turn-end:exit"])
  })
})

describe("a streaming chat turn", () => {
  let session: ChatRunner | null = null
  afterEach(async () => {
    await session?.dispose()
    session = null
  })

  it("defers an interrupt at rest to the ordinary interrupt while running and to the state owner after disposal", async () => {
    const log: string[] = []
    session = await streamingChat(log, captureBlocks().updateEntry)
    expect(await session.interruptExitCut("person")).toBe("running")
    session.prepareForShutdown("exit")
    await session.dispose()
    expect(await session.interruptExitCut("person")).toBe("ended")
    session = null
    expect(log.filter((entry) => entry.startsWith("turn-end:"))).toEqual(["turn-end:exit"])
  })

  it.each([{ save: "is stored", refused: false }, { save: "fails", refused: true }])("lets its saves go first from a person's interrupt until the interrupt $save", async ({ refused }) => {
    const log: string[] = []
    session = await streamingChat(log, captureBlocks().updateEntry, refused)
    expect(session.interrupt()).toBe(true)
    expect(log.at(-1)).toBe("window:opened")
    await session.savingPersonInterrupt?.catch(() => {})
    await session.dispose()
    session = null
    expect(log.filter((entry) => /^(window|turn-end):/.test(entry))).toEqual(["window:opened", "turn-end:person", "window:ended"])
  })

  const stops: { by: RuntimeInterruption; turnEnds: string[]; shown: string[] }[] = [
    { by: "exit", turnEnds: ["turn-end:exit"], shown: [] },
    { by: "runtime", turnEnds: ["turn-end:runtime"], shown: ["Interrupted by the runtime"] },
  ]
  it.each(stops)("records a stop as $by and displays only $shown", async ({ by, turnEnds, shown }) => {
    const log: string[] = []
    const blocks = captureBlocks()
    session = await streamingChat(log, blocks.updateEntry)
    session.prepareForShutdown(by)
    await session.dispose()
    session = null
    expect(log.filter((entry) => entry.startsWith("turn-end:"))).toEqual(turnEnds)
    expect(log).not.toContain("window:opened")
    expect(blocks.blocks().flatMap((block) => block.kind === "system" && block.message.startsWith("Interrupted") ? [block.message] : [])).toEqual(shown)
  })
})
