import { describe, expect, test } from "bun:test"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { InvariantViolation } from "../../../../../src/infra/guards/invariant"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import type { ProviderRequestAuditFact } from "../../../../../src/orchestration/session/runtime-facts/provider-request-audit-facts"
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection"
import { hashSystemPrompt, hashToolSurface } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-hash"
import { recordProviderStreamSummary } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-recorder"
import type { ProviderRequestAuditTool, ProviderStreamSummary, ProviderTransportContext } from "../../../../../src/orchestration/session/runtime-facts/provider-request-audit-types"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

function appendFact(store: LocalSqliteEventStore, sessionId: string, fact: ProviderRequestAuditFact): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type: fact.type,
    version: fact.version,
    timestamp: Date.now(),
    actor: fact.actor,
    sessionId,
    payload: fact.payload,
  })
}

describe("provider-request-audit projection invariants", () => {
  test("projects compaction purpose only for a prompt that states it", () => {
    const entries = loadProviderRequestAuditFromEvents([
      storedFact(promptFact("chat"), 1),
      storedFact(promptFact("compaction", { requestPurpose: "compaction" }), 2),
    ])

    expect(entries[0]?.prompt?.requestPurpose).toBeUndefined()
    expect(entries[1]?.prompt?.requestPurpose).toBe("compaction")
  })

  test("projects the tokenizer and the wire model only for a request that recorded them", () => {
    const current = requestedFact("current")
    const entries = loadProviderRequestAuditFromEvents([
      promptFact("v0.1.7"), toolSurfaceFact("v0.1.7"), requestedFact("v0.1.7"),
      promptFact("current", { tokenizer: "local:O200kBase" }), { ...current, payload: { ...current.payload, wireModelId: "openai/gpt-6-luna" } },
    ].map((fact, index) => storedFact(fact, index + 1)))

    expect(entries.map(({ prompt, request }) => [prompt?.tokenizer, request?.model, request?.wireModelId])).toEqual([
      [undefined, "gpt-6-luna", undefined],
      ["local:O200kBase", "gpt-6-luna", "openai/gpt-6-luna"],
    ])
  })

  test("reads a request that v0.1.3 recorded with a context manifest, before and after its manifest row is pruned", () => {
    const prompt = storedFact({
      type: "prompt.assembled", version: 5, actor: "flywheel",
      payload: {
        requestId: "manifest", identity: { providerSessionKey: "provider-1" }, turn: 1, promptKind: "chat",
        systemPromptHash: "a".repeat(64), toolSurfaceHash: "b".repeat(64), promptSha256: "c".repeat(64), messageCount: 1,
        estimatedContextTokens: 100, attemptStaticTokens: 10, contextWindow: 200_000, contextApplicationId: "application-1",
      },
    })
    const manifest = {
      ...prompt, id: "event-2", seq: 2, position: 2, type: "context.application.recorded", version: 2,
      payload: { requestId: "manifest", identity: { providerSessionKey: "provider-1" }, turn: 1, contextApplicationId: "application-1", applicationCount: 0, sequenceDigest: "d".repeat(64) },
    }

    const entries = loadProviderRequestAuditFromEvents([prompt, manifest])
    expect(entries).toMatchObject([{ requestId: "manifest", prompt: { promptKind: "chat" } }])
    expect(loadProviderRequestAuditFromEvents([prompt])).toEqual(entries)
  })

  test("a stream summary without prior prompt.assembled throws InvariantViolation kind=missing-producer-event", () => {
    const orphan = storedFact({
      type: "model.stream.summary.recorded", version: 3, actor: "flywheel",
      payload: streamSummary("ghost-request"),
    })

    let caught: unknown
    try {
      loadProviderRequestAuditFromEvents([orphan])
    } catch (err) {
      caught = err
    }

    if (!(caught instanceof InvariantViolation)) throw new TypeError("expected an InvariantViolation")
    expect(caught.kind).toBe("missing-producer-event")
    expect(caught.eventType).toBe("model.stream.summary.recorded")
    expect(caught.detail).toContain("ghost-request")
  })

  test("folds one usage row idempotently and rejects a second row of the same request", () => {
    const recorded: ProviderRequestAuditFact = {
      type: "model.usage.recorded",
      version: 5,
      actor: "provider",
      payload: {
        requestId: "req-1",
        attemptId: "attempt-1",
        identity,
        turn: 1,
        workflowAttemptId: "step-1",
        coverage: "complete",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
        reasoningTokens: 1,
        promptTokens: 15,
      },
    }
    const prompt = storedFact(promptFact("req-1"), 1)
    const usage = storedFact(recorded, 2)

    const entries = loadProviderRequestAuditFromEvents([prompt, usage, usage])
    expect(entries).toHaveLength(1)
    expect(entries[0]?.usage).toEqual({
      recordedAt: 2,
      attemptId: "attempt-1",
      workflowAttemptId: "step-1",
      coverage: "complete",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 3,
      cacheCreationInputTokens: 2,
      reasoningTokens: 1,
      promptTokens: 15,
    })
    expect(() => loadProviderRequestAuditFromEvents([prompt, usage, storedFact(recorded, 3)])).toThrow(InvariantViolation)
  })

  test("shares one immutable tool surface across a large unchanged-surface history", () => {
    const facts: ProviderRequestAuditFact[] = [promptFact("req-0"), toolSurfaceFact("req-0")]
    for (let index = 1; index < 2_000; index += 1) {
      facts.push(promptFact(`req-${index}`, { turn: index + 1 }))
    }

    const entries = loadProviderRequestAuditFromEvents(facts.map((fact, index) => storedFact(fact, index + 1)))
    const surface = entries[0]?.toolSurface
    expect(entries).toHaveLength(2_000)
    expect(entries.at(-1)).toMatchObject({ requestId: "req-1999", toolSurface: {
      tools: [{ name: "read" }], omittedTools: [{ name: "bash", reason: "scoped" }],
    } })
    expect(entries.every((entry) => entry.toolSurface === surface)).toBe(true)
    expect(Object.isFrozen(surface?.tools)).toBe(true)
    expect(Object.isFrozen(surface?.tools[0])).toBe(true)
  })

  test("writes strict v3 measurements and replays them unchanged", async () => {
    const dbFile = resolveEventStoreDbFile(projectStateDir(temporary("flywheel-provider-audit-projection-")))
    const sessionId = "audit-generation"
    const generation = { kind: "recorded", basis: "O200kBase", outputTokens: 12, durationMs: 1500, measuredBlocks: 2, excludedBlocks: 1 } as const
    const summary = { ...streamSummary("req-generation"), generation }
    const store = createSqliteEventStore(dbFile)
    try {
      appendFact(store, sessionId, promptFact("req-generation"))
      const audit = { observe(fact: ProviderRequestAuditFact) { appendFact(store, sessionId, fact) } }
      await recordProviderStreamSummary(audit, summary)
      await expect(recordProviderStreamSummary(audit, { ...summary, generation: { ...generation, outputTokens: -1 } })).rejects.toThrow()
      const facts = store.read({ aggregateId: `session:${sessionId}` })
      expect(facts.filter((fact) => fact.type === "model.stream.summary.recorded").map((fact) => fact.version)).toEqual([3])
    } finally {
      store.close()
    }
    const reopened = createSqliteEventStore(dbFile)
    try {
      const entries = loadProviderRequestAuditFromEvents(reopened.read({ aggregateId: `session:${sessionId}` }))
      expect(entries[0]?.stream?.generation).toEqual(summary.generation)
    } finally {
      reopened.close()
    }
  })

  test("distinguishes a prepared request from observed provider dispatch", () => {
    const opened = [storedFact(promptFact("req-prepared")), storedFact(toolSurfaceFact("req-prepared"), 2), storedFact(requestedFact("req-prepared"), 3)]
    const prepared = loadProviderRequestAuditFromEvents(opened)
    expect(prepared[0]).toMatchObject({ dispatchState: "prepared", preparedAt: 3 })
    expect(prepared[0]?.dispatchedAt).toBeUndefined()
    expect(prepared[0]?.requestedAt).toBeUndefined()

    const dispatched = storedFact(dispatchedFact("req-prepared"), 4)
    const observed = loadProviderRequestAuditFromEvents([...opened, dispatched])
    expect(observed[0]).toMatchObject({ dispatchState: "dispatched", preparedAt: 3, dispatchedAt: 4, requestedAt: 4 })
    expect(observed[0]?.completionState).toBe("unknown")

    const settled = loadProviderRequestAuditFromEvents([...opened, dispatched, storedFact(responseFact("req-prepared"), 5)])
    expect(settled[0]?.completionState).toBe("terminal")
  })

  test("projects the recorded profile identity and rejects an empty one", () => {
    const requested = requestedFact("req-profile")
    const opened = [storedFact(promptFact("req-profile")), storedFact(toolSurfaceFact("req-profile"), 2)]
    expect(loadProviderRequestAuditFromEvents([...opened, storedFact(requested, 3)])[0]?.request?.interactionProfileId).toBe("luna-native-v1")
    expect(() => loadProviderRequestAuditFromEvents([
      ...opened, { ...storedFact(requested, 3), payload: { ...requested.payload, interactionProfileId: "" } },
    ])).toThrow("interactionProfileId")
  })

  test("rejects duplicate, orphaned, mismatched, and out-of-order strict request facts", () => {
    const prompt = promptFact("req-strict")
    const toolSurface = toolSurfaceFact("req-strict")
    const requested = requestedFact("req-strict")
    const dispatched = dispatchedFact("req-strict")
    const terminal = responseFact("req-strict")

    expect(() => loadProviderRequestAuditFromEvents([
      storedFact(prompt), storedFact(toolSurface, 2), storedFact(prompt, 3), storedFact(requested, 4),
    ])).toThrow(InvariantViolation)
    expect(() => loadProviderRequestAuditFromEvents([
      storedFact(prompt), storedFact(toolSurface, 2), storedFact(requested, 3), storedFact(requested, 4),
    ])).toThrow(InvariantViolation)
    expect(() => loadProviderRequestAuditFromEvents([
      storedFact(prompt), storedFact(toolSurface, 2), storedFact(requested, 3),
      { ...storedFact(dispatched, 4), payload: { ...dispatched.payload, identity: { providerSessionKey: "other" } } },
    ])).toThrow(InvariantViolation)
    expect(() => loadProviderRequestAuditFromEvents([
      storedFact(prompt), storedFact(toolSurface, 2), storedFact(dispatched, 3), storedFact(requested, 4),
    ])).toThrow(InvariantViolation)
    expect(() => loadProviderRequestAuditFromEvents([
      storedFact(prompt), storedFact(toolSurface, 2), storedFact(requested, 3), storedFact(dispatched, 4),
      storedFact(terminal, 5), storedFact(terminal, 6),
    ])).toThrow(InvariantViolation)
  })

  test("resolves a request's prompt and tool bodies only in the scope that stores them", () => {
    const own = (requestId: string, position: number, owner: { aggregateId?: string; identity?: typeof identity & { conversationId?: string } }, bodies: boolean) => {
      const scoped = { requestId, identity: owner.identity ?? identity }
      const { systemPrompt: _body, ...hashes } = promptFact(requestId).payload
      return [
        storedFact({ ...promptFact(requestId), payload: { ...hashes, ...(bodies ? { systemPrompt: "system" } : {}), ...scoped } }, position),
        ...(bodies ? [storedFact({ ...toolSurfaceFact(requestId), payload: { ...toolSurfaceFact(requestId).payload, ...scoped } }, position + 1)] : []),
        storedFact({ ...requestedFact(requestId), payload: { ...requestedFact(requestId).payload, ...scoped } }, position + 2),
      ].map((fact) => ({ ...fact, aggregateId: owner.aggregateId ?? fact.aggregateId }))
    }
    const chat = { identity: { providerSessionKey: "chat", conversationId: "chat" } }
    const call = { identity: { providerSessionKey: "call-1" } }
    const nextCall = { identity: { providerSessionKey: "call-2" } }
    const missing = { kind: "missing-producer-event" }
    // The one-shot requests of one owner share their bodies, and so do the requests of one conversation.
    expect(loadProviderRequestAuditFromEvents([...own("a", 1, call, true), ...own("b", 4, nextCall, false)])).toHaveLength(2)
    expect(loadProviderRequestAuditFromEvents([...own("a", 1, chat, true), ...own("b", 4, chat, false)])).toHaveLength(2)
    // A body of the same hash in another scope does not stand in for a missing one.
    for (const [owner, other] of [[call, { ...call, aggregateId: "workflow:test" }], [call, chat], [chat, call]] as const) {
      const events = [...own("a", 1, other, true), ...own("b", 4, owner, false)]
      let caught: unknown
      try { loadProviderRequestAuditFromEvents(events) } catch (error) { caught = error }
      expect(caught).toMatchObject(missing)
    }
  })

  test("projects transport context only for a response that recorded it", () => {
    const opened = [storedFact(promptFact("req-context")), storedFact(toolSurfaceFact("req-context"), 2), storedFact(requestedFact("req-context"), 3)]
    const failed = loadProviderRequestAuditFromEvents([...opened, storedFact(responseFact("req-context", { outcome: "stream_error" }), 4)])[0]?.response
    expect(failed?.outcome).toBe("stream_error")
    expect(failed).not.toHaveProperty("transportContext")

    const transportContext: ProviderTransportContext = {
      identity: "claude-engine", additions: [{ part: "system", kind: "billing", at: 0 }], hiddenRequests: [{ source: "retry-line:thinking-signature" }], notRecorded: ["cache_control count"],
    }
    expect(loadProviderRequestAuditFromEvents([...opened, storedFact(responseFact("req-context", { transportContext }), 4)])[0]?.response).toMatchObject({ outcome: "ok", transportContext })
  })

})

function storedFact(fact: ProviderRequestAuditFact, position = 1): Parameters<typeof loadProviderRequestAuditFromEvents>[0][number] {
  return {
    id: `event-${position}`, aggregateId: "session:test", sessionId: "test", seq: position,
    type: fact.type, version: fact.version, actor: fact.actor, timestamp: position, payload: fact.payload, position,
  }
}

type FactOf<Type extends ProviderRequestAuditFact["type"]> = Extract<ProviderRequestAuditFact, { type: Type }>

const identity = { providerSessionKey: "provider-1" }
const tools: ProviderRequestAuditTool[] = [{
  name: "read", registrationId: "read.native", executableId: "read", kind: "function", inputFormatSha256: "f".repeat(64),
  description: "Read", input_schema: { type: "object" },
}]
const omittedTools = [{ name: "bash", reason: "scoped" }] as const
const toolSurfaceHash = hashToolSurface(tools, omittedTools)

function promptFact(requestId: string, overrides: Partial<FactOf<"prompt.assembled">["payload"]> = {}): FactOf<"prompt.assembled"> {
  return {
    type: "prompt.assembled",
    version: 5,
    actor: "flywheel",
    payload: {
      requestId,
      identity,
      turn: 1,
      promptKind: "chat",
      systemPromptHash: hashSystemPrompt("system"),
      systemPrompt: "system",
      toolSurfaceHash,
      promptSha256: "a".repeat(64),
      messageCount: 1,
      estimatedContextTokens: 100,
      attemptStaticTokens: 10,
      contextWindow: 200_000,
      ...overrides,
    },
  }
}

function toolSurfaceFact(requestId: string): FactOf<"tool_surface.selected"> {
  return { type: "tool_surface.selected", version: 5, actor: "flywheel", payload: { requestId, identity, turn: 1, toolSurfaceHash, tools, omittedTools } }
}

function requestedFact(requestId: string): FactOf<"model.requested"> {
  return {
    type: "model.requested", version: 6, actor: "flywheel",
    payload: { requestId, identity, turn: 1, model: "gpt-6-luna", accessProvider: "openai_api", modelFamily: "openai", interactionProfileId: "luna-native-v1" },
  }
}

function dispatchedFact(requestId: string): FactOf<"model.request.dispatched"> {
  return { type: "model.request.dispatched", version: 2, actor: "provider", payload: { requestId, identity, turn: 1 } }
}

function responseFact(requestId: string, overrides: Partial<FactOf<"model.response_received">["payload"]> = {}): FactOf<"model.response_received"> {
  return { type: "model.response_received", version: 3, actor: "provider", payload: { requestId, identity, turn: 1, outcome: "ok", durationMs: 1, ...overrides } }
}

function streamSummary(requestId: string): ProviderStreamSummary {
  return {
    requestId,
    identity,
    turn: 1,
    rawEventCount: 2,
    completedAt: 2_000,
    durationMs: 1_000,
    outcome: "ok",
    countsBySource: { normalized: 2 },
    countsByKind: { thinking_delta: 1, text_delta: 1 },
    firstVisibleDeltaMs: 100,
    interDelta: { count: 1, meanMs: 200, p50Ms: 200, p90Ms: 200, p99Ms: 200, maxMs: 200, ge1s: 0, ge2s: 0, ge5s: 0, ge10s: 0 },
    watchdog: { thinkingStallCount: 0 },
    recovery: { streamRetryCount: 0, reasoningDisabledRetryCount: 0 },
    bigGapTransitions: [],
    generation: { kind: "unavailable", reason: "tokenizer-preparation-failed" },
  }
}
