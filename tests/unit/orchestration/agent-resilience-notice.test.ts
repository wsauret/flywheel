import { describe, expect, it } from "bun:test"
import { runWithResilience } from "../../../src/orchestration/agent-runtime/runner/agent-resilience.js"
import type { AgentRunResult } from "../../../src/orchestration/agent-runtime/types.js"
import type { SessionNoticeOperation } from "../../../src/infra/substrate/events/session-notice.js"
import { createProjectNotificationSink } from "../../../src/orchestration/modules/project-notifications/sink.js"

describe("runWithResilience notices", () => {
  it("stays quiet while running and clears provider notices on success", async () => {
    const notices: SessionNoticeOperation[] = []
    const messages: string[] = []
    const states: string[] = []
    const pending = Promise.withResolvers<AgentRunResult>()
    const result = runWithResilience(() => pending.promise, {
      setConnectionState: (state) => { states.push(state) },
      pushSystemMessage: (message) => { messages.push(message) },
      onNotice: (operation) => { notices.push(operation) },
    })

    expect(notices).toEqual([])
    pending.resolve({ servedRequests: 1, durationMs: 100, providerSessionKey: "s1", terminal: { kind: "completed" } })
    expect(await result).toMatchObject({ providerSessionKey: "s1", terminal: { kind: "completed" } })
    expect(states).toEqual(["connected"])
    expect(messages).toEqual([])
    expect(notices).toEqual([{ type: "resolve-scope", scope: "runner:provider" }])
  })

  it("surfaces a terminal stall without restarting the runner", async () => {
    const noticeOperations: SessionNoticeOperation[] = []
    const systemMessages: string[] = []
    const states: string[] = []
    const requestContexts: Array<string | undefined> = []

    const result = await runWithResilience(
      (attempt) => {
        requestContexts.push(attempt.requestContext)
        return Promise.resolve<AgentRunResult>({ servedRequests: 0,
          durationMs: 50,
          terminal: { kind: "stream_stalled", message: "idle timeout", attribution: { kind: "unattributed" } },
        })
      },
      {
        setConnectionState: (state) => { states.push(state) },
        pushSystemMessage: (message) => { systemMessages.push(message) },
        onNotice: (operation) => { noticeOperations.push(operation) },
      },
    )

    expect(requestContexts).toEqual([undefined])
    expect(states).toEqual(["connected"])
    expect(result.terminal).toMatchObject({ kind: "stream_stalled" })
    expect(noticeOperations.filter((operation) => operation.type === "upsert")).toEqual([])
    expect(systemMessages).toHaveLength(1)
    expect(systemMessages[0]).toContain("Model response stalled")
  })

  it("reports overload once without a reconnect notice", async () => {
    const noticeOperations: SessionNoticeOperation[] = []
    const messages: string[] = []
    const states: string[] = []
    const terminal = { kind: "api_overloaded", message: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' } as const
    let attempt = 0
    const result = await runWithResilience(
      async () => {
        attempt++
        return { servedRequests: 0, durationMs: 50, terminal }
      },
      {
        setConnectionState: (state) => { states.push(state) },
        pushSystemMessage: (message) => { messages.push(message) },
        onNotice: (operation) => { noticeOperations.push(operation) },
      },
    )

    expect(attempt).toBe(1)
    expect(result.terminal).toEqual(terminal)
    expect(states).toEqual(["connected"])
    expect(noticeOperations).toEqual([{ type: "resolve-scope", scope: "runner:provider" }])
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain("Provider overloaded.")
    expect(messages[0]).toContain("/model")
    expect(messages[0]).toContain("Provider detail: Overloaded")
    expect(messages[0]).not.toContain('{"type"')
  })

  it("bounds a long provider detail where the transcript shows it", async () => {
    const messages: string[] = []
    const terminal = { kind: "transient_disconnect", message: "z".repeat(1000) } as const
    const states: string[] = []
    const result = await runWithResilience(
      async () => ({ servedRequests: 0, durationMs: 50, terminal }),
      { setConnectionState: (state) => { states.push(state) }, pushSystemMessage: (message) => { messages.push(message) } },
    )
    expect(result.terminal).toEqual(terminal)
    expect(states).toEqual(["connected"])
    expect(messages).toHaveLength(1)
    expect(messages.at(-1)).toContain(`Provider detail: ${"z".repeat(400)}...`)
    expect(messages.at(-1)).not.toContain("z".repeat(401))
  })

  it("records a terminal auth api_error as one complete transcript message, leaving no notice behind", async () => {
    const noticeOperations: SessionNoticeOperation[] = []
    const systemMessages: string[] = []
    const result = await runWithResilience(
      () => Promise.resolve<AgentRunResult>({ servedRequests: 0,
        durationMs: 10,
        terminal: { kind: "api_error", message: "401 Incorrect API key provided by OpenAI", recovery: { kind: "none" } },
      }),
      {
        setConnectionState: () => {},
        pushSystemMessage: (message: string) => { systemMessages.push(message) },
        onNotice: (operation) => { noticeOperations.push(operation) },
      },
    )

    expect(result.terminal.kind).toBe("api_error")
    // The terminal exit resolves any progress notice and upserts nothing:
    // the transcript message is the one surface, guidance included.
    expect(noticeOperations).toEqual([{ type: "resolve-scope", scope: "runner:provider" }])
    expect(systemMessages).toHaveLength(1)
    expect(systemMessages[0]).toContain("Authentication failed.")
    expect(systemMessages[0]).toContain("/auth")
  })

  it("keeps the full guidance in the system message when no notice channel exists", async () => {
    const systemMessages: string[] = []
    const terminal = { kind: "api_error", message: "429 usage limit reached", recovery: { kind: "none" } } as const
    const states: string[] = []
    const result = await runWithResilience(
      async () => ({ servedRequests: 0, durationMs: 10, terminal }),
      {
        setConnectionState: (state) => { states.push(state) },
        pushSystemMessage: (message) => { systemMessages.push(message) },
      },
    )
    expect(result.terminal).toEqual(terminal)
    expect(states).toEqual(["connected"])
    expect(systemMessages).toHaveLength(1)
    expect(systemMessages[0]).toContain("Out of credits")
    expect(systemMessages[0]).toContain("/model")
  })
})

describe("project notification sink", () => {
  it("closes admission when durable settlement starts", async () => {
    const operations: string[] = []
    const activeSources = new Set(["accepted", "rejected"])
    const sink = createProjectNotificationSink({
      profileJournal: () => { throw new Error("a run notice names no profile") },
      retireProjectCopies: async () => {},
      journal: {
        raise: async () => { throw new Error("raise is not used") },
        resolve: async (sourceId) => { operations.push(sourceId) },
        activeSourceIds: async () => new Set(activeSources),
      },
    })

    void sink.apply({ type: "resolve", sourceId: "accepted" })
    const settled = sink.settled()
    await expect(sink.apply({ type: "resolve", sourceId: "rejected" })).rejects.toThrow("notification admission is closed")
    await settled

    expect(operations).toEqual(["accepted"])
  })
})
