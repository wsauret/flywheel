import { describe, expect, mock, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log.js"
import type { StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeSummaryProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/runtime-summary-projection.js"
import type { RuntimeBackgroundSummaryResult } from "../../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import type { SessionCatalogRow } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { Session } from "../../../../../../src/orchestration/session/metadata/schemas.js"

function readyRow(id: string, totalTokens: number): Extract<SessionCatalogRow, { readonly totalsLoading: false }> {
  return {
    id,
    kind: "chat",
    title: id,
    lifecycleState: "inactive",
    notices: [],
    inputMode: { kind: "chat" },
    lastUpdated: "2026-01-01T00:00:00.000Z",
    executionCwd: "/workspace",
    totalsLoading: false,
    totalCost: totalTokens / 100,
    totalBilledCost: totalTokens / 200,
    priceUnavailable: false,
    totalTokens,
    contextPercent: 10,
    contextPromptTokens: totalTokens,
    durationMs: 50,
  }
}

function loadingResult(ids: readonly string[]): RuntimeBackgroundSummaryResult {
  return {
    rows: ids.map((id) => ({
      id,
      kind: "chat" as const,
      title: id,
      lifecycleState: "inactive" as const,
      notices: [],
      inputMode: { kind: "chat" as const },
      lastUpdated: "2026-01-01T00:00:00.000Z",
      executionCwd: "/workspace",
      totalsLoading: true as const,
    })),
    errors: [],
    totalsLoading: true,
    generationSpeeds: {},
  }
}

function readyResult(ids: readonly string[], totalTokens = 10): RuntimeBackgroundSummaryResult {
  return { rows: ids.map((id) => readyRow(id, totalTokens)), errors: [], totalsLoading: false, generationSpeeds: {} }
}

function usage(sessionId: string): StoredFact {
  return {
    id: `usage-${sessionId}`,
    aggregateId: `session:${sessionId}`,
    sessionId,
    type: "model.usage.measured",
    version: 6,
    timestamp: 1,
    actor: "flywheel",
    payload: {},
    position: 1,
    seq: 1,
  }
}

describe("runtime summary projection", () => {
  test("settles an empty initial admission and stays silent for later sessions", async () => {
    const log = spyOn(DebugLog, "record").mockImplementation(() => {})
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => readyResult(ids),
        waitForTotals: async (ids) => readyResult(ids),
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    try {
      await projection.admit([])
      expect(log.mock.calls.map(([record]) => record.type)).toEqual(["startup.started", "startup.finished"])
      expect(log.mock.calls[1]?.[0].payload).toMatchObject({
        outcome: "ready",
        stages: { publication: { counts: { requested: 0, ready: 0, loading: 0 } } },
      })
      await projection.admit(["later"])
      await projection.settled()
      expect(projection.view("later")).toMatchObject({ totalsLoading: false })
      projection.dispose()
      expect(log).toHaveBeenCalledTimes(2)
    } finally {
      projection.dispose()
      log.mockRestore()
    }
  })

  test("aggregates overlapping admissions without extending the initial cohort", async () => {
    const log = spyOn(DebugLog, "record").mockImplementation(() => {})
    const first = Promise.withResolvers<RuntimeBackgroundSummaryResult>()
    const second = Promise.withResolvers<RuntimeBackgroundSummaryResult>()
    let calls = 0
    const projection = createRuntimeSummaryProjection({
      background: { sessionSummaryImmediate: () => ++calls === 1 ? first.promise : second.promise, waitForTotals: async (ids) => readyResult(ids) },
      sessionPlacements: { placement: async () => null, observe: () => {} }, onStored: () => () => {},
    })
    try {
      const initial = projection.admit(["one", "two"])
      const overlapping = projection.admit(["one", "later"])
      second.resolve(readyResult(["one", "later"]))
      await overlapping
      expect(log).toHaveBeenCalledTimes(1)
      first.resolve(readyResult(["one", "two"]))
      await initial
      expect(log.mock.calls.map(([record]) => record.type)).toEqual(["startup.started", "startup.finished"])
      expect(log.mock.calls[1]?.[0].payload).toMatchObject({ outcome: "ready", stages: { immediateRead: { count: 2, counts: { sessions: 4 } }, publication: { counts: { requested: 2, ready: 2 } } } })
    } finally {
      projection.dispose()
      log.mockRestore()
    }
  })

  test("one delayed replay replaces the loading views and finishes startup once", async () => {
    const info = spyOn(DebugLog, "record").mockImplementation(() => {})
    const replay = Promise.withResolvers<RuntimeBackgroundSummaryResult>()
    const requested: (readonly string[])[] = []
    const projection = createRuntimeSummaryProjection({
      context: { projectRoot: "/workspace" },
      background: {
        sessionSummaryImmediate: async (ids) => loadingResult(ids),
        waitForTotals: (ids) => { requested.push(ids); return replay.promise },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    try {
      const admission = projection.admit(["one", "two"])
      expect(projection.view("one")).toEqual({ totalsLoading: true })
      expect(projection.view("two")).toEqual({ totalsLoading: true })
      await admission
      expect(info.mock.calls.map(([record]) => record.type)).toEqual(["startup.started"])
      replay.resolve(readyResult(["one", "two"]))
      await projection.settled()
      expect(requested).toEqual([["one", "two"]])
      expect(projection.view("one")).toEqual({ totalsLoading: false, row: readyRow("one", 10) })
      expect(projection.view("two")).toEqual({ totalsLoading: false, row: readyRow("two", 10) })
      expect(info.mock.calls.map(([record]) => record.type)).toEqual(["startup.started", "startup.finished"])
      expect(info.mock.calls[1]?.[0].payload).toMatchObject({ outcome: "ready", context: { projectRoot: "/workspace", pid: String(process.pid) }, stages: { publication: { counts: { requested: 2, ready: 2, loading: 0 } } }, elapsedMs: expect.any(Number) })
      await projection.admit(["one"])
      await projection.settled()
      expect(info).toHaveBeenCalledTimes(2)
    } finally {
      projection.dispose()
      info.mockRestore()
    }
  })

  test("bounds failed initial replay and reports incomplete totals at disposal", async () => {
    const info = spyOn(DebugLog, "record").mockImplementation(() => {})
    try {
      const failed = createRuntimeSummaryProjection({
        background: {
          sessionSummaryImmediate: async (ids) => loadingResult(ids),
          waitForTotals: async () => { throw new Error("failure") },
        },
        sessionPlacements: { placement: async () => null, observe: () => {} }, onStored: () => () => {},
      })
      await failed.admit(["loading"])
      await failed.settled()
      await failed.admit(["loading"])
      await failed.settled()
      failed.dispose()
      expect(info.mock.calls.map(([record]) => record.type)).toEqual(["startup.started", "startup.finished"])
      expect(info.mock.calls[1]?.[0].payload).toMatchObject({ outcome: "incomplete", stages: { totalsWait: { status: "failed", count: 2 }, publication: { counts: { failures: 2, loading: 1 } } } })
    } finally {
      mock.restore()
    }
  })

  test("a relevant child commit retains held child and ancestor totals until replay completes", async () => {
    const replay = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let listener: ((events: readonly StoredFact[]) => void) | undefined
    let totalTokens = 10
    let stale = false
    const reads: string[] = []
    const requests: string[][] = []
    const updates: string[][] = []
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => {
          requests.push([...ids])
          return stale ? loadingResult(ids) : readyResult(ids, totalTokens)
        },
        waitForTotals: async (ids) => {
          started.resolve()
          await replay.promise
          stale = false
          return readyResult(ids, totalTokens)
        },
      },
      sessionPlacements: {
        observe: () => {},
        placement: async (id) => {
          reads.push(id)
          const common = {
            label: id,
            lastUpdated: "2026-01-01T00:00:00.000Z",
            lifecycleState: "inactive" as const,
            executionCwd: "/workspace",
          }
          const session: Session = id === "child"
            ? { ...common, kind: "subagent", command: "subagent", conversationId: "child-conversation", launchedFrom: { parentSessionId: "parent", toolUseId: "tool-1" } }
            : { ...common, kind: "chat", command: "chat", conversationId: "parent-conversation" }
          return session
        },
      },
      onStored: (next) => { listener = next; return () => { listener = undefined } },
    })
    projection.subscribe((ids) => { updates.push([...ids]) })
    await projection.admit(["child", "parent", "unrelated"])
    await projection.settled()
    updates.length = 0
    totalTokens = 30
    stale = true

    listener?.([usage("child")])
    expect(projection.view("child")).toEqual({ totalsLoading: false, row: readyRow("child", 10) })
    await started.promise
    expect(reads).toEqual(["child", "parent"])
    expect(updates).toEqual([])
    expect(projection.view("parent")).toEqual({ totalsLoading: false, row: readyRow("parent", 10) })
    replay.resolve()
    await projection.settled()
    expect(new Set(updates.flat())).toEqual(new Set(["child", "parent"]))
    expect(requests).toEqual([
      ["child", "parent", "unrelated"],
      ["child", "parent"],
    ])
    expect(projection.view("parent")).toEqual({ totalsLoading: false, row: readyRow("parent", 30) })
    projection.dispose()
  })

  test("a stream summary on a nested child refreshes only that child, and usage beside it still reaches the ancestors", async () => {
    const requests: string[][] = []
    const reads: string[] = []
    const common = { lastUpdated: "2026-01-01T00:00:00.000Z", lifecycleState: "inactive" as const, executionCwd: "/workspace" }
    const sessions = new Map<string, Session>([
      ["root", { ...common, label: "root", kind: "chat", command: "chat", conversationId: "root-conversation" }],
      ["child", { ...common, label: "child", kind: "subagent", command: "subagent", conversationId: "child-conversation", launchedFrom: { parentSessionId: "root", toolUseId: "tool-child" } }],
      ["grandchild", { ...common, label: "grandchild", kind: "subagent", command: "subagent", conversationId: "grandchild-conversation", launchedFrom: { parentSessionId: "child", toolUseId: "tool-grandchild" } }],
    ])
    let listener: ((events: readonly StoredFact[]) => void) | undefined
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => { requests.push([...ids].sort()); return readyResult(ids) },
        waitForTotals: async (ids) => readyResult(ids),
      },
      sessionPlacements: { observe: () => {}, placement: async (id) => { reads.push(id); return sessions.get(id) ?? null } },
      onStored: (next) => { listener = next; return () => { listener = undefined } },
    })
    const refreshed = async (events: readonly StoredFact[]) => {
      requests.length = 0
      reads.length = 0
      listener?.(events)
      for (let turn = 0; turn < 10; turn++) await Bun.sleep(0)
      await projection.settled()
      return { requests: [...requests], reads: [...reads] }
    }
    const streamSummary = (sessionId: string): StoredFact => ({ ...usage(sessionId), id: `stream-${sessionId}`, type: "model.stream.summary.recorded", version: 3 })
    try {
      await projection.admit(["root", "child", "grandchild"])
      expect(await refreshed([streamSummary("grandchild")])).toEqual({ requests: [["grandchild"]], reads: [] })
      expect((await refreshed([streamSummary("grandchild"), usage("grandchild")])).requests).toEqual([["child", "grandchild", "root"]])
    } finally {
      projection.dispose()
    }
  })

  test("a held chat refreshes for usage in its workflow descendants and never for its fork", async () => {
    let totalTokens = 10
    // The order in which the projection fed and read the placement owner.
    const placementCalls: string[] = []
    const requests: string[][] = []
    const common = { lastUpdated: "2026-01-01T00:00:00.000Z", lifecycleState: "inactive" as const, executionCwd: "/workspace" }
    const sessions = new Map<string, Session>([
      ["parent", { ...common, label: "parent", kind: "chat", command: "chat", conversationId: "parent-conversation" }],
      ["fork", { ...common, label: "fork", kind: "chat", command: "chat", conversationId: "fork-conversation", launchedFrom: { parentSessionId: "parent" } }],
      ["workflow", { ...common, label: "workflow", kind: "subagent", command: "subagent", conversationId: "workflow-conversation", launchedFrom: { parentSessionId: "parent", toolUseId: "tool-workflow" } }],
      ["agent", { ...common, label: "agent", kind: "subagent", command: "subagent", conversationId: "agent-conversation", launchedFrom: { parentSessionId: "workflow", toolUseId: "tool-agent" } }],
    ])
    let listener: ((events: readonly StoredFact[]) => void) | undefined
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => { requests.push([...ids]); return readyResult(ids, totalTokens) },
        waitForTotals: async (ids) => readyResult(ids, totalTokens),
      },
      sessionPlacements: {
        observe: () => { placementCalls.push("observe") },
        placement: async (id) => { placementCalls.push("read"); return sessions.get(id) ?? null },
      },
      onStored: (next) => { listener = next; return () => { listener = undefined } },
    })
    const refreshed = async (sessionId: string) => {
      requests.length = 0
      totalTokens += 10
      listener?.([usage(sessionId)])
      for (let turn = 0; turn < 10; turn++) await Bun.sleep(0)
      await projection.settled()
      return requests
    }
    try {
      await projection.admit(["parent"])
      requests.length = 0
      listener?.(["tool.input.completed", "tool.result.recorded", "model.requested"].map(type => ({ ...usage("agent"), type })))
      await Bun.sleep(0)
      await projection.settled()
      expect(placementCalls).toEqual(["observe"])
      expect(requests).toEqual([])
      expect(await refreshed("workflow")).toEqual([["parent"]])
      expect(projection.view("parent")).toEqual({ totalsLoading: false, row: readyRow("parent", 20) })
      expect(await refreshed("agent")).toEqual([["parent"]])
      expect(projection.view("parent")).toEqual({ totalsLoading: false, row: readyRow("parent", 30) })
      // The owner serves repeated usage without a durable read only when it
      // observes each batch before the walk reads it.
      placementCalls.length = 0
      expect(await refreshed("agent")).toEqual([["parent"]])
      expect(placementCalls).toEqual(["observe", "read", "read", "read"])
      expect(await refreshed("fork")).toEqual([])
    } finally {
      projection.dispose()
    }
  })

  test("a failed replay remains loading and retries on the next read", async () => {
    let attempts = 0
    let ready = false
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => ready ? readyResult(ids) : loadingResult(ids),
        waitForTotals: async (ids) => {
          attempts++
          if (attempts === 1) throw new Error("replay failed")
          ready = true
          return readyResult(ids)
        },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })

    await projection.admit(["retry"])
    await projection.settled()
    expect(projection.view("retry")).toEqual({ totalsLoading: true })
    await projection.admit(["retry"])
    await projection.settled()
    expect(attempts).toBe(2)
    expect(projection.view("retry")).toEqual({ totalsLoading: false, row: readyRow("retry", 10) })
    projection.dispose()
  })

  test("an admission whose subscriber throws settles, still reaches every other subscriber, and records the failure at ERROR", async () => {
    spyOn(DebugLog, "isOpen").mockReturnValue(true)
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const projection = createRuntimeSummaryProjection({
      background: { sessionSummaryImmediate: async (ids) => readyResult(ids), waitForTotals: async (ids) => readyResult(ids) },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    const heard: string[] = []
    projection.subscribe(() => { throw new Error("catalog publish failed") })
    projection.subscribe((sessionIds) => { heard.push(...sessionIds) })
    try {
      await projection.admit(["held"])
      expect(heard).toEqual(["held"])
      expect(record.mock.calls.map(([input]) => input).filter((input) => input.type === "log.error")).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ message: "runtime summary subscriber failed", sessions: 1, error: "catalog publish failed" }) }),
      ])
    } finally {
      projection.dispose()
      mock.restore()
    }
  })

  test("current totals wait for the replay that states a fact stored before the call, for a held and a new session", async () => {
    const replay = Promise.withResolvers<void>()
    let tokens = 10
    let stale = false
    const published: string[][] = []
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => stale ? loadingResult(ids) : readyResult(ids, tokens),
        waitForTotals: async (ids) => {
          await replay.promise
          stale = false
          return readyResult(ids, tokens)
        },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    await projection.admit(["held"])
    projection.subscribe((ids) => { published.push([...ids]) })
    published.length = 0

    // The store holds a later usage, and no refresh has started for it.
    tokens = 40
    stale = true
    let current = false
    const reading = projection.current(["held", "new"]).then(() => { current = true })
    await Bun.sleep(0)
    expect(current).toBe(false)
    expect(projection.view("held")).toEqual({ totalsLoading: false, row: readyRow("held", 10) })
    replay.resolve()
    await reading
    expect(projection.view("held")).toEqual({ totalsLoading: false, row: readyRow("held", 40) })
    expect(projection.view("new")).toEqual({ totalsLoading: false, row: readyRow("new", 40) })
    expect(published).toEqual([["held", "new"]])
    projection.dispose()
  })

  test("current totals join a running refresh and wait for a read that began after the call", async () => {
    const reads: { readonly tokens: number; readonly done: PromiseWithResolvers<void> }[] = []
    let tokens = 10
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => loadingResult(ids),
        // A read states the store as it was when the read began.
        waitForTotals: async (ids) => {
          const read = { tokens, done: Promise.withResolvers<void>() }
          reads.push(read)
          await read.done.promise
          return readyResult(ids, read.tokens)
        },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    await projection.admit(["held"])
    await Bun.sleep(0)
    expect(reads).toHaveLength(1)

    tokens = 40
    let current = false
    const reading = projection.current(["held"]).then(() => { current = true })
    reads[0]?.done.resolve()
    await Bun.sleep(0)
    expect(current).toBe(false)
    expect(reads.map((read) => read.tokens)).toEqual([10, 40])
    reads[1]?.done.resolve()
    await reading
    expect(projection.view("held")).toEqual({ totalsLoading: false, row: readyRow("held", 40) })
    projection.dispose()
  })

  test("current totals report a failed read while a view keeps the held totals", async () => {
    let unreadable = false
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => readyResult(ids, 10),
        waitForTotals: async (ids) => {
          if (unreadable) throw new Error("summary read timed out")
          return readyResult(ids, 10)
        },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    await projection.admit(["held"])
    unreadable = true
    await expect(projection.current(["held"])).rejects.toThrow("summary read timed out")
    expect(projection.view("held")).toEqual({ totalsLoading: false, row: readyRow("held", 10) })
    projection.dispose()
  })

  test("last known totals show as updating, a listing gets its exact ones when the rebuild ends, and a result that needs them gets them at once", async () => {
    const updating = (ids: readonly string[]): RuntimeBackgroundSummaryResult => ({ rows: ids.map((id) => ({ ...readyRow(id, 5), totalsUpdating: true as const })), errors: [], totalsLoading: true, generationSpeeds: {} })
    const waits: { readonly ids: readonly string[]; readonly wanted: string; readonly done: PromiseWithResolvers<RuntimeBackgroundSummaryResult> }[] = []
    const published: string[][] = []
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => updating(ids),
        waitForTotals: (ids, wanted) => { const wait = { ids, wanted, done: Promise.withResolvers<RuntimeBackgroundSummaryResult>() }; waits.push(wait); return wait.done.promise },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    projection.subscribe((ids) => { published.push([...ids]) })
    const settle = async () => { for (let turn = 0; turn < 5; turn++) await Bun.sleep(0) }
    try {
      await projection.admit(["one", "two", "three"])
      expect(projection.view("one")).toEqual({ totalsLoading: false, row: { ...readyRow("one", 5), totalsUpdating: true } })
      // An admission of one session, such as a budget or a detail, waits as a listing does.
      await projection.admit(["front"])
      const settledTurn = projection.current(["front"])
      await settle()
      expect(waits.map(({ ids, wanted }) => [ids, wanted])).toEqual([[["one", "two", "three"], "rebuilt"], [["front"], "now"]])
      published.length = 0
      waits[1]?.done.resolve(readyResult(["front"], 40))
      await settledTurn
      expect(projection.view("front")).toEqual({ totalsLoading: false, row: readyRow("front", 40) })

      // A refresh never takes exact totals back to the last known ones.
      await projection.admit(["front"])
      expect(projection.view("front")).toEqual({ totalsLoading: false, row: readyRow("front", 40) })
      expect(published).toEqual([["front"]])
      expect(projection.view("one")).toMatchObject({ row: { totalsUpdating: true } })
      // The rebuild finds damage in one of them, whose last known totals go.
      waits[0]?.done.resolve({ ...readyResult(["one", "two"], 41), rows: [...readyResult(["one", "two"], 41).rows, ...loadingResult(["three"]).rows], errors: [{ sessionId: "three", scope: "budget", reason: "damaged usage" }] })
      await settle()
      expect(projection.view("one")).toEqual({ totalsLoading: false, row: readyRow("one", 41) })
      expect(projection.view("three")).toEqual({ totalsLoading: true })
      expect(projection.errors("three")).toEqual([{ sessionId: "three", scope: "budget", reason: "damaged usage" }])
    } finally {
      for (const { ids, done } of waits) done.resolve(readyResult(ids))
      projection.dispose()
    }
  })

  test("a read that began earlier and ends later never takes totals back", async () => {
    const reads: PromiseWithResolvers<RuntimeBackgroundSummaryResult>[] = []
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: () => { const read = Promise.withResolvers<RuntimeBackgroundSummaryResult>(); reads.push(read); return read.promise },
        waitForTotals: async (ids) => readyResult(ids, 40),
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    try {
      const listing = projection.admit(["one", "two"])
      await projection.current(["one"])
      reads[0]?.resolve(readyResult(["one", "two"], 10))
      await listing
      expect(projection.view("one")).toEqual({ totalsLoading: false, row: readyRow("one", 40) })
      expect(projection.view("two")).toEqual({ totalsLoading: false, row: readyRow("two", 10) })
      // While the index rebuilds, an immediate read states the totals of the
      // last fold, also when a newer fold runs.
      const listed = projection.admit(["one"])
      reads[1]?.resolve({ ...readyResult(["one"], 20), totalsLoading: true })
      await listed
      expect(projection.view("one")).toEqual({ totalsLoading: false, row: readyRow("one", 40) })
    } finally {
      projection.dispose()
    }
  })

  test("the next public admission observes an independent writer without a local stored event", async () => {
    const replay = Promise.withResolvers<void>()
    let tokens = 10
    let stale = false
    const projection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async (ids) => stale ? loadingResult(ids) : readyResult(ids, tokens),
        waitForTotals: async (ids) => {
          await replay.promise
          stale = false
          return readyResult(ids, tokens)
        },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    await projection.admit(["independent"])
    expect(projection.view("independent")).toEqual({ totalsLoading: false, row: readyRow("independent", 10) })

    tokens = 40
    stale = true
    await projection.admit(["independent"])
    expect(projection.view("independent")).toEqual({ totalsLoading: false, row: readyRow("independent", 10) })
    replay.resolve()
    await projection.settled()
    expect(projection.view("independent")).toEqual({ totalsLoading: false, row: readyRow("independent", 40) })
    projection.dispose()
  })
})
