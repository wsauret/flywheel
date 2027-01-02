import { afterEach, describe, expect, spyOn, test } from "bun:test"
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { asAsyncEventReadSurface, CorruptEventRowError, type EventStoreAppend, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { Database } from "bun:sqlite"
import { heldSessionLineage, sessionSubtree } from "../../../../../src/orchestration/session/metadata/catalog/session-subtree.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { RequestPurpose } from "../../../../../src/infra/providers/llm/usage/request-purpose.js"
import type { MeasuredUsageEntry as UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"
import { createSessionStatsReader } from "../../../../../src/orchestration/modules/subscription-usage/session-stats.js"
import { acquireSessionSummaryIndex } from "../../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import { dbFile, readyBudget, removeIndexDirectories, sourceFor } from "../../session/_summary-index-fixtures.js"

const SCRATCH = resolve("/scratch")

const indexes = new Set<ReturnType<typeof acquireSessionSummaryIndex>>()
afterEach(async () => {
  await Promise.all([...indexes].map(index => index.dispose()))
  indexes.clear()
  removeIndexDirectories()
})

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

function fixture() {
  const events: StoredFact[] = []
  const store = inMemoryEventReader(events)
  const source = asAsyncEventReadSurface(store)
  const reads: NonNullable<Parameters<typeof store.read>[0]>[] = []
  /** Ids of stored facts whose payload a page serves as a damaged row. */
  const corrupt = new Set<string>()
  const reader = {
    capturePosition: source.capturePosition,
    latestPosition: source.latestPosition,
    readPage: async (query: Parameters<typeof source.readPage>[0], upper: number, after: number, tolerant?: boolean) => {
      reads.push({ ...query, afterPosition: after })
      const page = await source.readPage(query, upper, after, tolerant)
      return { ...page, facts: page.facts.map((fact) => fact instanceof CorruptEventRowError || !corrupt.has(fact.id) ? fact : new CorruptEventRowError({
        aggregateId: fact.aggregateId, seq: fact.seq, type: fact.type, version: fact.version, timestamp: fact.timestamp, actor: fact.actor,
        sessionId: fact.sessionId, eventId: fact.id, position: fact.position, rawPayload: "{",
      }, "Payload is not JSON")) }
    },
  }
  function append(sessionId: string, type: string, version: number, actor: EventStoreAppend["actor"], payload: EventStoreAppend["payload"], owner: "session" | "workflow" = "session") {
    const position = events.length + 1
    events.push({ aggregateId: `${owner}:${sessionId}`, sessionId, type, version, actor, payload, position, seq: events.filter((event) => event.sessionId === sessionId).length, id: String(position), timestamp: position })
    return String(position)
  }
  function usage(sessionId: string, n: number, { classification = "real_spend", price = { kind: "priced", estimatedUsd: n, rateCard: {}, provenance: "test" }, purpose, owner }: {
    readonly classification?: "real_spend" | "subscription_equivalent"; readonly price?: UsageEntry["price"]; readonly purpose?: RequestPurpose; readonly owner?: "session" | "workflow"
  } = {}) {
    append(sessionId, "model.usage.measured", 6, "provider", {
      attemptId: uuid(n), occurredAt: "2025-01-01T00:00:00.000Z", profileId: "profile",
      attribution: classification === "real_spend" ? { kind: "candidate", providerId: "provider" } : { kind: "candidate", providerId: "provider", instanceId: "account" },
      spendMode: classification === "real_spend" ? "direct_api" : "included",
      credentialLineage: uuid(100), model: n === 3 ? "second" : "first", coverage: "complete",
      tokens: { input: n, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1 },
      classification, price, currency: "USD", budgetStreamId: "runner", ...(purpose ? { requestPurpose: purpose } : {}),
    }, owner)
  }
  function tool(sessionId: string, n: number, outcome: string) {
    append(sessionId, "tool.input.completed", 2, "agent", { toolUseId: `call-${n}`, providerCallId: `call-${n}`, providerToolName: "search", modelRequestId: "request-1", toolName: "search", input: {}, inputBytes: 0, inputSha256: "", inputPreview: "", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false })
    append(sessionId, "tool.result.recorded", 3, "flywheel", { toolUseId: `call-${n}`, outcome, contentPreview: "recorded output" })
  }
  function generation(sessionId: string, n: number, model: string, reasoningEffort: string | undefined, durationMs: number) {
    append(sessionId, "model.requested", 6, "flywheel", {
      requestId: uuid(n), identity: { providerSessionKey: sessionId }, turn: 1,
      model, accessProvider: "openai", modelFamily: "gpt", interactionProfileId: "default",
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    append(sessionId, "model.stream.summary.recorded", 3, "flywheel", {
      requestId: uuid(n), identity: { providerSessionKey: sessionId }, turn: 1, rawEventCount: 2,
      countsBySource: {}, countsByKind: {}, interDelta: { count: 0, meanMs: 0, p50Ms: 0, p90Ms: 0, p99Ms: 0, maxMs: 0, ge1s: 0, ge2s: 0, ge5s: 0, ge10s: 0 },
      watchdog: { thinkingStallCount: 0 }, recovery: { streamRetryCount: 0, reasoningDisabledRetryCount: 0 },
      bigGapTransitions: [], generation: { kind: "recorded", basis: "O200kBase", outputTokens: 100, durationMs, measuredBlocks: 1, excludedBlocks: 0 },
    })
  }
  function child(sessionId: string, parentSessionId: string) {
    append(sessionId, "session.created", 6, "flywheel", {
      kind: "subagent", command: "subagent", conversationId: sessionId, label: sessionId,
      createdAt: "2025-01-01", lastUpdated: "2025-01-01", lifecycleState: "active",
      executionCwd: SCRATCH, launchedFrom: { parentSessionId, toolUseId: `launch-${sessionId}` },
    })
  }
  const counter = countStateRequests(reader)
  const file = dbFile()
  const index = acquireSessionSummaryIndex(file, counter.reader)
  indexes.add(index)
  const read = createSessionStatsReader(() => index)
  async function stats(id: string) {
    await index.replay()
    const result = await read(id)
    assert.ok(!result.loading)
    return result
  }
  return { append, usage, tool, generation, child, reads, events, corrupt, reader, counter, index, file, stats }
}

describe("session statistics", () => {
  test("uses canonical validation, recovery, and missing-input tool outcomes", async () => {
    const f = fixture()
    f.tool("root", 1, "interrupted")
    f.append("root", "tool.result.recorded", 3, "flywheel", { toolUseId: "call-1", outcome: "ok" })
    f.append("root", "tool.validation.failed", 1, "flywheel", {
      toolUseId: "invalid", toolName: "search", input: {}, inputBytes: 0, inputSha256: "", inputPreview: "",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, reason: "Invalid query",
    })
    f.append("root", "tool.result.recorded", 3, "flywheel", { toolUseId: "missing-input", outcome: "error" })
    expect(await f.stats("root")).toMatchObject({
      partial: true,
      tools: [
        { name: "search", calls: 2, errors: 1, interrupted: 0 },
        { name: "unrecorded", calls: 1, errors: 1 },
      ],
    })
  })

  test("uses a workflow's corrected outcome rather than its provisional error", async () => {
    const f = fixture()
    f.append("root", "tool.input.completed", 2, "agent", {
      toolUseId: "workflow-call", providerCallId: "workflow-call", providerToolName: "workflow", modelRequestId: "request-1", toolName: "workflow", input: { source: { kind: "path", path: "test.workflow.yaml" }, description: "task" },
      inputBytes: 0, inputSha256: "", inputPreview: "", executionMode: "background", traceKind: "subagent", childHasOwnViewport: true,
    })
    const priorResultEventId = f.append("root", "tool.result.recorded", 3, "flywheel", { toolUseId: "workflow-call", outcome: "error" })
    expect((await f.stats("root")).tools[0]?.errors).toBe(1)
    f.append("root", "workflow.tool_result.corrected", 1, "flywheel", {
      toolUseId: "workflow-call", childSessionId: "child", workflowDefinitionId: "test", description: "task",
      priorResultEventId, outcome: "ok", bytes: 0, sha256: "", preview: "",
    })
    expect((await f.stats("root")).tools[0]).toMatchObject({ name: "workflow", calls: 1, errors: 0 })
  })

  test("counts unmeasured and partial requests beside a complete one and adds only reported tokens", async () => {
    const f = fixture()
    f.usage("root", 1)
    const attempt = {
      occurredAt: "2025-01-01T00:00:00.000Z", profileId: "profile", attribution: { kind: "candidate", providerId: "provider" }, spendMode: "direct_api",
      credentialLineage: uuid(90), model: "first", classification: "real_spend", budgetStreamId: "runner",
    }
    f.append("root", "model.usage.measured", 6, "provider", { ...attempt, attemptId: uuid(2), coverage: "unmeasured" })
    f.append("root", "model.usage.measured", 6, "provider", {
      ...attempt, attemptId: uuid(3), coverage: "partial", currency: "USD",
      tokens: { input: 7, output: 3, cacheRead: null, cacheWrite: 0, reasoning: 0 }, price: { kind: "priced", estimatedUsd: 0.5, rateCard: {}, provenance: "test" },
    })
    const stats = await f.stats("root")
    expect(stats).toMatchObject({ totals: { attempts: 2, unmeasuredAttempts: 1, partialAttempts: 1, cacheComplete: false, estimatedBilledUsd: 1.5 }, models: [{ model: "first", cacheComplete: false }] })
    expect(stats.totals.tokens.input).toBe(8)
  })

  test.each(["one reading", "process restart"] as const)("matches summary totals for a subagent that recorded only cumulative turn totals: %s", async (scenario) => {
    const f = fixture()
    f.child("child", "root")
    const turn = () => f.append("child", "model.turn.completed", 1, "provider", {
      isError: false, totalCostUsd: 3, billedCostUsd: 3, usage: { input_tokens: 30, output_tokens: 3 },
    })
    turn()
    if (scenario === "process restart") f.append("child", "budget.process.started", 1, "flywheel", {})
    turn()
    const summary = await readyBudget(dbFile(), f.events, "root")
    const stats = await f.stats("root")
    assert.ok(summary?.budget)
    expect(summary?.errors).toEqual({})
    expect(summary?.budget).toMatchObject(scenario === "one reading" ? { totalCost: 3, totalTokens: 33 } : { totalCost: 6, totalTokens: 66 })
    expect(stats.totals.estimatedBilledUsd + stats.totals.includedValueUsd).toBe(summary.budget.totalCost)
    expect(stats.totals.tokens.total).toBe(summary.budget.totalTokens)
    expect(stats).toMatchObject({ partial: true, totals: { cacheComplete: false }, descendantCount: 1, models: [] })
  })

  test("includes a launched workflow and its nested agent in descendant work, but never a fork", async () => {
    const f = fixture()
    for (const [id, kind, parent] of [["workflow", "subagent", "root"], ["agent", "subagent", "workflow"], ["sibling", "subagent", "root"], ["fork", "chat", "root"], ["fork-agent", "subagent", "fork"]] as const) {
      f.append(id, "session.created", 6, "flywheel", {
        kind, command: kind, conversationId: id, label: id,
        createdAt: "2025-01-01", lastUpdated: "2025-01-01", lifecycleState: "active",
        executionCwd: SCRATCH, launchedFrom: { parentSessionId: parent, toolUseId: `launch-${id}` },
      })
    }
    // A fork publishes a link from its source as well as its launch origin.
    f.append("root", "session.child.linked", 1, "flywheel", { childSessionId: "fork", lastUpdated: "2025-01-01T00:00:00.000Z" })
    f.usage("workflow", 20)
    f.usage("agent", 3, { classification: "subscription_equivalent" })
    f.usage("sibling", 5)
    f.usage("fork", 7)
    f.usage("fork-agent", 9)
    f.generation("fork", 10, "first", "medium", 1000)
    const root = await f.stats("root")
    expect(root).toMatchObject({
      descendantCount: 3,
      descendants: { attempts: 3, estimatedBilledUsd: 25, includedValueUsd: 3, tokens: { input: 28 } },
      generation: { totals: { measuredRequests: 0 } },
    })
    expect((await f.stats("agent")).agent).toBe(true)
    expect(await f.stats("fork")).toMatchObject({ descendantCount: 1, descendants: { tokens: { input: 9 } } })
    // Adoption appends the ownership fact on the workflow and the adopter's link in one batch.
    f.append("workflow", "session.ownership.adopted", 1, "flywheel", {
      parentSessionId: "sibling", parentConversationId: "sibling-conversation", toolUseId: "adopt", lastUpdated: "2025-01-01T00:00:00.000Z",
    })
    f.append("sibling", "session.child.linked", 1, "flywheel", { childSessionId: "workflow", lastUpdated: "2025-01-01T00:00:00.000Z" })
    expect((await f.stats("root")).descendants.tokens.input).toBe(28)
    expect((await f.stats("sibling")).descendants.tokens.input).toBe(23)
  })

  test("counts the calls that a fork made, not the ones that it copied", async () => {
    const f = fixture()
    f.tool("fork", 1, "error")
    f.append("fork", "session.forked", 1, "flywheel", {})
    f.tool("fork", 2, "ok")
    expect((await f.stats("fork")).tools).toMatchObject([{ name: "search", calls: 1, errors: 0 }])
  })

  test("counts the requests that Flywheel sent by itself in the totals and by kind, with a workflow's own title, and leaves an older record to the totals", async () => {
    const f = fixture()
    f.child("child", "root")
    f.append("workflow", "workflow.run.registered", 1, "flywheel", { launchedFrom: { parentSessionId: "root" } }, "workflow")
    f.append("other", "workflow.run.registered", 1, "flywheel", { launchedFrom: { parentSessionId: "unrelated" } }, "workflow")
    f.usage("root", 1)
    f.usage("root", 2, { purpose: "script-call" })
    f.usage("root", 4, { purpose: "session-title" })
    f.usage("child", 5, { purpose: "script-call", classification: "subscription_equivalent" })
    f.usage("other", 6, { purpose: "session-title", owner: "workflow" })
    expect(await f.stats("root")).toMatchObject({
      descendantCount: 1, totals: { attempts: 4, estimatedBilledUsd: 7, includedValueUsd: 5 },
      ownRequests: [
        { purpose: "session-title", attempts: 1, estimatedBilledUsd: 4 },
        { purpose: "script-call", attempts: 2, estimatedBilledUsd: 2, includedValueUsd: 5, tokens: { input: 7 } },
      ],
    })
    // The poll that follows advances the same fold.
    f.usage("workflow", 10, { purpose: "session-title", owner: "workflow" })
    const later = await f.stats("root")
    expect(later).toMatchObject({ descendantCount: 1, direct: { attempts: 3 }, descendants: { attempts: 2 }, totals: { attempts: 5, estimatedBilledUsd: 17 } })
    expect(later.ownRequests.map(({ purpose, attempts, estimatedBilledUsd }) => [purpose, attempts, estimatedBilledUsd])).toEqual([["session-title", 2, 14], ["script-call", 2, 2]])
    expect((await f.stats("child")).ownRequests.map(({ purpose }) => purpose)).toEqual(["script-call"])
    f.usage("workflow", 11, { owner: "workflow" })
    f.corrupt.add(String(f.events.length))
    await expect(f.stats("root")).rejects.toThrow("Some session records could not be read.")
    expect((await f.stats("child")).totals.attempts).toBe(1)
  })

  test("skips an unreadable link or creation and reports each once per process by id and kind", async () => {
    const warn = spyOn(Log.create({ service: "session-lineage" }), "warn").mockImplementation(() => {})
    try {
      const f = fixture()
      f.child("child", "root")
      const link = f.append("root", "session.child.linked", 1, "flywheel", { childSessionId: 7 })
      const creation = f.append("lost", "session.created", 99, "flywheel", { kind: "subagent" })
      const damaged = f.append("broken", "session.created", 6, "flywheel", {})
      f.corrupt.add(damaged)
      f.usage("child", 2)
      const lineage = heldSessionLineage(f.reader)
      expect(sessionSubtree(await lineage.replay(), "root")).toEqual(["root", "child"])
      f.usage("child", 3)
      await lineage.replay()
      expect(sessionSubtree(await heldSessionLineage({ ...f.reader }).replay(), "root")).toEqual(["root", "child"])
      await expect(f.stats("root")).rejects.toThrow("Some session records could not be read.")
      expect(await f.stats("child")).toMatchObject({ direct: { tokens: { input: 5 } } })
      expect(warn.mock.calls).toEqual([
        ["session lineage fact skipped", { sessionId: "root", eventId: link, eventType: "session.child.linked", eventVersion: 1, position: Number(link), reason: "schema-mismatch" }],
        ["session lineage fact skipped", { sessionId: "lost", eventId: creation, eventType: "session.created", eventVersion: 99, position: Number(creation), reason: "schema-mismatch" }],
        ["session lineage fact skipped", { sessionId: "broken", eventId: damaged, eventType: "session.created", eventVersion: 6, position: Number(damaged), reason: "corrupt-row" }],
      ])
    } finally {
      warn.mockRestore()
    }
  })

  test("reads nested leaf usage once and refreshes on later committed facts", async () => {
    const f = fixture()
    f.append("root", "session.child.linked", 1, "flywheel", { childSessionId: "child", lastUpdated: "2025-01-01T00:00:00.000Z" })
    f.append("child", "session.child.linked", 1, "flywheel", { childSessionId: "grandchild", lastUpdated: "2025-01-01T00:00:00.000Z" })
    for (const id of ["child", "grandchild"]) f.append(id, "session.created", 6, "flywheel", {
      kind: "subagent", command: "subagent", conversationId: id, label: id,
      createdAt: "2025-01-01", lastUpdated: "2025-01-01", lifecycleState: "active",
      executionCwd: SCRATCH, launchedFrom: { parentSessionId: id === "child" ? "root" : "child", toolUseId: `launch-${id}` },
    })
    f.usage("root", 1)
    f.append("root", "model.turn.completed", 1, "provider", {
      isError: false, totalCostUsd: 1, billedCostUsd: 1, usage: { input_tokens: 1, output_tokens: 2 },
    })
    f.usage("child", 2, { classification: "subscription_equivalent" })
    f.usage("child", 2, { classification: "subscription_equivalent" })
    f.usage("grandchild", 3, { price: { kind: "unavailable", reason: "No rate" } })
    f.generation("root", 1, "first", "medium", 1000)
    f.generation("child", 2, "first", "high", 9000)
    f.generation("grandchild", 3, "second", undefined, 5000)
    f.generation("sibling", 4, "unrelated", "medium", 1000)
    for (const [n, outcome] of ["error", "blocked", "cancelled", "interrupted", "stopped", "ok"].entries()) f.tool("root", n, outcome)
    expect(f.reads).toHaveLength(0)
    const first = await f.stats("root")
    expect(first).toMatchObject({
      descendantCount: 2, partial: false,
      direct: { attempts: 1, estimatedBilledUsd: 1, includedValueUsd: 0 },
      descendants: { attempts: 2, estimatedBilledUsd: 0, includedValueUsd: 2, priceUnavailable: true },
      totals: { attempts: 3, estimatedBilledUsd: 1, includedValueUsd: 2, priceUnavailable: true },
      tools: [{ name: "search", calls: 6, errors: 1, blocked: 1, cancelled: 1, interrupted: 1, stopped: 1 }],
    })
    expect(first.totals.tokens).toEqual({ input: 6, output: 6, cacheRead: 9, cacheWrite: 12, reasoning: 3, total: 12 })
    expect(first.models.map(({ model, attempts }) => [model, attempts])).toEqual([["first", 2], ["second", 1]])
    expect(first.generation).toMatchObject({
      coverageComplete: true,
      totals: { outputTokens: 300, durationMs: 15000, measuredRequests: 3, unmeasuredRequests: 0, averageTokensPerSecond: 20 },
      models: [
        { model: "first", reasoningEffort: "high", outputTokens: 100, durationMs: 9000 },
        { model: "first", reasoningEffort: "medium", outputTokens: 100, durationMs: 1000 },
        { model: "second", reasoningEffort: null, outputTokens: 100, durationMs: 5000 },
      ],
    })
    expect((await f.stats("child")).generation.totals).toMatchObject({ measuredRequests: 2, durationMs: 14000 })
    expect(f.reads.every((query) => query.aggregateId === undefined || ["session:root", "session:child", "session:grandchild"].includes(query.aggregateId))).toBe(true)
    f.usage("grandchild", 4)
    expect((await f.stats("root")).totals).toMatchObject({ attempts: 4, estimatedBilledUsd: 5 })
  })

  test("reads only what changed on each poll, whatever the descendant count", async () => {
    const polls = async (descendants: number) => {
      const f = fixture()
      const { stats, counter } = f
      for (let index = 0; index < descendants; index++) {
        f.child(`child-${index}`, "root")
        f.usage(`child-${index}`, 10 + index)
        f.tool(`child-${index}`, index, "ok")
        f.generation(`child-${index}`, 1000 + index, "first", "medium", 1000)
      }
      await stats("root")
      counter.take()
      const costs: [number, number][] = []
      const poll = async () => {
        const result = await stats("root")
        const requests = counter.take()
        costs.push([requests.length, factsRead(requests)])
        return result
      }
      expect((await poll()).totals.attempts).toBe(descendants)
      f.usage("child-0", 5000)
      expect((await poll()).totals.attempts).toBe(descendants + 1)
      f.child("late", "child-0")
      f.usage("late", 5001)
      f.tool("late", 5001, "error")
      expect(await poll()).toMatchObject({ descendantCount: descendants + 1, totals: { attempts: descendants + 2 }, tools: [{ name: "search", calls: descendants + 1, errors: 1 }] })
      return costs
    }
    const few = await polls(4)
    expect(await polls(80)).toEqual(few)
    // An idle poll folds nothing; a change folds its own facts and no history.
    expect(few.map(([, facts]) => facts)).toEqual([0, 1, 4])
  })

  test("tool results only change affected counts and do not invalidate catalog totals", async () => {
    const f = fixture()
    f.child("agent", "root")
    f.usage("root", 1)
    await f.index.replay()
    const db = new Database(f.file)
    try {
      db.exec(`create table writes(name text);
        create trigger count_changes after update on session_summary_metric when new.family='tool'
        begin insert into writes values(new.session_id); end`)
      f.tool("agent", 1, "ok")
      expect((await f.index.readImmediate(["root"])).status).toBe("ready")
      expect((await f.stats("root")).tools).toMatchObject([{ calls: 1, errors: 0 }])
      expect(db.query("select * from writes").all()).toEqual([])
      f.tool("agent", 2, "error")
      expect((await f.stats("root")).tools).toMatchObject([{ calls: 2, errors: 1 }])
      expect(db.query("select distinct name from writes order by name").all()).toEqual([{ name: "agent" }, { name: "root" }])
    } finally { db.close() }
  })

  test.each([true, false])("settled tokens include new descendant usage without a rebuild owner (current: %s)", async current => {
    const f = fixture()
    f.usage("root", 1)
    if (current) await f.index.replay()
    f.child("child", "root")
    f.usage("child", 2)
    const executor = acquireSessionSummaryIndex(f.file, f.reader, { shared: false, rebuilds: false })
    indexes.add(executor)
    const tokens = await executor.readSettledTokens("root")
    expect(tokens).toEqual({ input: 3, output: 4, cacheRead: 6, cacheWrite: 8, reasoning: 2, total: 7 })
    f.usage("child", 3)
    expect(await executor.readSettledTokens("root")).toMatchObject({ input: 6, output: 6, total: 12 })
  })

  test("shares concurrent opens and reads complete details after restart without a history page", async () => {
    const f = fixture()
    f.child("child", "root")
    f.usage("child", 1)
    f.generation("child", 1, "first", "high", 1000)
    f.tool("child", 1, "blocked")
    const counter = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader(f.events)))
    const file = dbFile()
    const first = acquireSessionSummaryIndex(file, counter.reader)
    try { await first.replay() } finally { await first.dispose() }
    counter.take()
    const index = acquireSessionSummaryIndex(file, counter.reader)
    try {
      const read = createSessionStatsReader(() => index)
      const requests = Array.from({ length: 7 }, () => read("root"))
      const results = await Promise.all(requests)
      expect(results[0]).toMatchObject({ descendantCount: 1, totals: { attempts: 1 }, tools: [{ blocked: 1 }], generation: { totals: { measuredRequests: 1 } } })
      expect(factsRead(counter.take())).toBe(0)
      expect(new Set(requests).size).toBe(1)
      expect(await read("child")).toMatchObject({ agent: true, direct: { attempts: 1 } })
      expect(factsRead(counter.take())).toBe(0)
      f.usage("child", 2)
      expect(await read("root")).toMatchObject({ updating: true, totals: { attempts: 1 } })
      await index.replay()
      const latest = await read("root")
      expect(latest).not.toHaveProperty("updating")
      expect(latest).toMatchObject({ totals: { attempts: 2 } })
    } finally { await index.dispose() }
  })

  test("shows only last known totals while the account rebuilds, then serves the complete breakdown", async () => {
    const f = fixture()
    f.usage("root", 2)
    await f.index.replay()
    await f.index.dispose()
    const db = new Database(f.file)
    try { db.exec("pragma user_version = 16") } finally { db.close() }
    f.usage("root", 3)
    const executor = acquireSessionSummaryIndex(f.file, f.reader, { shared: false, rebuilds: false })
    indexes.add(executor)
    const read = createSessionStatsReader(() => executor)
    f.reads.length = 0
    const loading = await read("root")
    expect(loading).toMatchObject({ loading: true, updating: true, budget: { totalCost: 2, totalTokens: 4 } })
    expect(loading).not.toHaveProperty("models")
    expect(f.reads).toEqual([])
    const account = acquireSessionSummaryIndex(f.file, f.reader)
    indexes.add(account)
    await account.replay()
    expect(await read("root")).toMatchObject({ totals: { attempts: 2, estimatedBilledUsd: 5 } })
  })

  test("never publishes the page in the middle of a catch-up as a completed breakdown", async () => {
    const f = fixture()
    f.usage("root", 1)
    f.usage("other", 4)
    const history = sourceFor(f.events, 2)
    const between: unknown[] = []
    const index = acquireSessionSummaryIndex(dbFile(), history.source, {
      yieldToNextTask: async () => { between.push(await read("root"), await read("other")) },
    })
    indexes.add(index)
    const read = createSessionStatsReader(() => index)
    await index.replay()
    // The first replay also gives the turn back in its middle when the host is slow.
    between.length = 0
    f.usage("root", 2)
    f.usage("root", 3)
    f.usage("other", 5)
    history.append(...f.events.slice(2))
    await index.replay()
    expect(between).toMatchObject([
      { updating: true, sessionId: "root", totals: { attempts: 1, estimatedBilledUsd: 1 } },
      { updating: true, sessionId: "other", totals: { attempts: 1, estimatedBilledUsd: 4 } },
    ])
    expect(await read("root")).toMatchObject({ totals: { attempts: 3 } })
  })

  test("returns zero for an empty session", async () => {
    const f = fixture()
    f.append("empty", "budget.process.started", 1, "flywheel", {})
    expect(await f.stats("empty")).toMatchObject({ partial: false, descendantCount: 0, totals: { attempts: 0 }, tools: [], ownRequests: [] })
  })
})
