import { describe, expect, test } from "bun:test"
import { Rpc } from "effect/rpc"
import { createProjectControlClient } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { projectSessionCatalogRow, replaceCatalogTotals } from "../../../../src/orchestration/session/control/session-catalog-row.js"
import type { RuntimeBackgroundSummaryResult } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import type { SessionCatalogRow, SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { sessionCursor, type RuntimeUiPatch, type RuntimeUiPatchPayload } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { budgetCursor, type BudgetView } from "../../../../src/protocol/session/budget-protocol-types.js"
import type { RuntimeSessionDetailView } from "../../../../src/protocol/session/session-detail-protocol-types.js"
import { statusCursor, type StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { sessionSummaryFact } from "../../../fixtures/session-summary-history.js"
import { runtimeDispatch, runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { durableRow } from "./_frontend-projection-fixtures.js"
import { fixture, privateExecutor } from "./_project-control-client-fixture.js"

const RESTING: StatusView = {
  activity: "idle", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0,
  activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false,
  startedAt: 0, streamingStartedAt: null, accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
}

/** What a reading says: its token total, with `~` while the total is a last known one. */
const reading = (totals: { readonly totalsLoading: boolean; readonly totalsUpdating?: boolean; readonly totalTokens?: number; readonly tokens?: number } | null | undefined): string =>
  !totals ? "none" : totals.totalsLoading ? "loading" : `${totals.totalsUpdating ? "~" : ""}${totals.totalTokens ?? totals.tokens}`

const withTotals = <Row extends SessionRow>(row: Row, totalTokens: number, updating: boolean): Row => replaceCatalogTotals(row, { totalsLoading: false, row: {
  ...(updating ? { totalsUpdating: true as const } : {}), totalTokens, totalCost: 1, totalBilledCost: 1, priceUnavailable: false, contextPercent: 10, contextPromptTokens: 100, durationMs: 50,
} })
const budgetOf = (tokens: number, updating: boolean): BudgetView => ({ totalsLoading: false, ...(updating ? { totalsUpdating: true as const } : {}), tokens, cost: 1, billedCost: 1, priceUnavailable: false, contextPercent: 10, contextPromptTokens: 100 })
const last = (tokens: number) => ({ tokens, updating: true })
const exact = (tokens: number) => ({ tokens, updating: false })

/** One project whose index rebuilds: an executor that runs the `live` chats
 *  and knows their last totals, 5 tokens each, and an account history whose
 *  waits the test answers. */
function rebuilding(live: readonly string[], options: { readonly listed?: readonly string[]; readonly children?: readonly string[]; readonly baseline?: Promise<void> } = {}) {
  const said = new Map<string, { readonly tokens: number; readonly updating: boolean }>()
  const saying = (sessionId: string) => said.get(sessionId) ?? last(5)
  const executor = privateExecutor()
  const metadata = (id: string) => durableRow(id, { label: id, lifecycleState: options.listed?.includes(id) ? "inactive" : "active" })
  const catalogRow = (id: string, totals = saying(id)): SessionCatalogRow => {
    const row = projectSessionCatalogRow(metadata(id))
    if (row.kind !== "chat") throw new Error("Expected a chat")
    return { ...withTotals(row, totals.tokens, totals.updating), activity: options.listed?.includes(id) ? "absent" : "idle" }
  }
  const detail = (id: string): RuntimeSessionDetailView => {
    const { tokens, updating } = saying(id)
    const base = { id, source: "live" as const, conversationId: `conversation-${id}`, streamingToolText: {}, status: RESTING, budget: budgetOf(tokens, updating) }
    if (!options.children?.includes(id)) {
      const row = catalogRow(id)
      if (row.kind !== "chat") throw new Error("Expected a chat")
      return { ...base, kind: "chat", row }
    }
    const child = metadata(id)
    if (child.kind !== "chat") throw new Error("Expected a chat fixture")
    const row = projectSessionCatalogRow({ ...child, kind: "subagent", parentSessionId: "chat", launchedFrom: { parentSessionId: "chat", conversationId: "conv-chat", toolUseId: "launch" } })
    if (row.kind !== "subagent") throw new Error("Expected a subagent")
    return { ...base, kind: "subagent", row: withTotals(row, tokens, updating) }
  }
  const f = fixture({
    ...executor.client,
    dispatch: runtimeDispatch({
      "session.activate": async ({ sessionId }) => ({ ok: true, sessionId }),
      "session.close": async ({ sessionId }) => ({ ok: true, sessionId, sessionCatalogRow: catalogRow(sessionId) }),
    }),
    query: runtimeQuery({
      budgetSnapshot: async ({ sessionIds }) => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: budgetOf(saying(sessionId).tokens, saying(sessionId).updating) })) }),
      sessionDetail: async ({ sessionId }) => ({ view: detail(sessionId) }),
    }),
  })
  for (const id of [...live, ...options.listed ?? []]) f.metadata.set(id, metadata(id))
  const waits: { readonly ids: readonly string[]; readonly wanted: string; answer(tokens: number): void; fail(): void }[] = []
  const answerOf = (ids: readonly string[], tokens: number, updating: boolean): RuntimeBackgroundSummaryResult => ({ rows: ids.map((id) => catalogRow(id, { tokens, updating })), errors: [], totalsLoading: updating, generationSpeeds: {} })
  const client = createProjectControlClient({
    ...f.options,
    history: {
      ...f.options.history,
      snapshot: async () => { await options.baseline; return answerOf([...live, ...options.listed ?? []], 5, true) },
      sessionSummaryImmediate: async (ids) => answerOf(ids, 5, true),
      waitForTotals: (ids, wanted) => {
        const done = Promise.withResolvers<RuntimeBackgroundSummaryResult>()
        waits.push({ ids, wanted, answer: (tokens) => { done.resolve(answerOf(ids, tokens, false)) }, fail: () => { done.reject(new Error("history read failed")) } })
        return done.promise
      },
    },
  })
  const patches: RuntimeUiPatch[] = []
  client.subscribe((event) => { if (event.type === "patch") patches.push(event.patch) })
  const settle = async () => { for (let turn = 0; turn < 15; turn++) await Bun.sleep(0) }
  const publish = async (sessionId: string, domain: "row" | "budget" | "loading" | "status") => {
    // The account hears its executor from the task after it opens.
    await settle()
    const { tokens, updating } = saying(sessionId)
    executor.bus.publish(domain === "status" ? { cursor: statusCursor(sessionId), payload: { kind: "status.updated", status: RESTING } } : domain === "row"
      ? { cursor: sessionCursor(sessionId), payload: { kind: "session.updated", row: catalogRow(sessionId) } }
      : { cursor: budgetCursor(sessionId), payload: { kind: "budget.updated", budget: domain === "loading" ? { totalsLoading: true } : budgetOf(tokens, updating) } })
    await settle()
  }
  /** The totals that the patches of one kind gave a session since the last call. */
  const seen = new Map<string, number>()
  const heard = (sessionId: string, kind: "budget.updated" | "session.updated" | "session_detail.changed"): string[] => {
    const from = seen.get(`${sessionId} ${kind}`) ?? 0
    seen.set(`${sessionId} ${kind}`, patches.length)
    const totals = (payload: RuntimeUiPatchPayload) => payload.kind === "budget.updated" ? payload.budget : payload.kind === "session.updated" || payload.kind === "session_detail.changed" ? payload.row : null
    return patches.slice(from).flatMap(({ cursor, payload }) => cursor.scope === "session" && cursor.sessionId === sessionId && payload.kind === kind ? [reading(totals(payload))] : [])
  }
  return {
    client, waits, said, settle, publish, heard, stored: f.stored,
    show: (sessionId: string, connection: Rpc.ServerClient) => client.dispatch({ type: "session.activate", sessionId }, connection),
    async close() {
      for (const wait of waits) wait.answer(0)
      await client.close()
      await executor.bus.clear()
    },
  }
}

describe("the account's totals of the chats that clients show", () => {
  test("its exact totals replace an executor's last known ones in every patch and answer, and the mark never comes back", async () => {
    const project = rebuilding(["one"])
    const connection = new Rpc.ServerClient(1)
    const { client, waits, heard, publish, said } = project
    const budget = async () => reading((await client.query({ type: "budgetSnapshot", sessionIds: ["one"] })).views[0]?.view)
    const row = async () => reading((await client.query({ type: "snapshot" })).rows[0])
    const detail = async () => { const { view } = await client.query({ type: "sessionDetail", sessionId: "one" }); return [reading(view?.row), reading(view?.budget)] }
    try {
      await client.query({ type: "snapshot" })
      await publish("one", "row")
      await project.show("one", connection)
      await client.query({ type: "sessionDetailSnapshot", sessionIds: ["one"] }, { connection })
      await project.settle()
      expect([await budget(), await row(), ...await detail()]).toEqual(["~5", "~5", "~5", "~5"])
      expect(waits.map(({ ids, wanted }) => [ids, wanted])).toEqual([[["one"], "now"]])
      for (const kind of ["budget.updated", "session.updated", "session_detail.changed"] as const) heard("one", kind)

      waits[0]?.answer(40)
      await project.settle()
      expect(heard("one", "budget.updated")).toEqual(["40"])
      expect(heard("one", "session.updated")).toEqual(["40"])
      expect(heard("one", "session_detail.changed")).toEqual(["40"])

      // The executor still knows no better than its last known totals.
      await publish("one", "row")
      await publish("one", "budget")
      await publish("one", "loading")
      expect([...heard("one", "budget.updated"), ...heard("one", "session.updated"), ...heard("one", "session_detail.changed")].filter((total) => total !== "40")).toEqual([])
      expect([await budget(), await row(), ...await detail()]).toEqual(["40", "40", "40", "40"])
      const closed = await client.dispatch({ type: "session.close", sessionId: "one" }, connection)
      expect(closed.ok && "sessionCatalogRow" in closed ? reading(closed.sessionCatalogRow) : "none").toBe("40")

      // Once the rebuild ends, the executor's totals reach clients as before.
      said.set("one", exact(41))
      await publish("one", "row")
      await publish("one", "budget")
      expect([heard("one", "budget.updated"), heard("one", "session.updated").at(-1), await budget(), await row()]).toEqual([["41"], "41", "41", "41"])
    } finally {
      await project.close()
    }
  })

  test("open chats are asked for one at a time, the one in front first and then in the order they were shown, and listed chats wait for the rebuild", async () => {
    const project = rebuilding(["a", "b", "c", "d"], { listed: ["old", "older"] })
    const connection = new Rpc.ServerClient(1)
    const { client, waits } = project
    const asked = () => waits.filter(({ wanted }) => wanted === "now").map(({ ids }) => ids.join(","))
    const present = (sessionId: string) => client.dispatch({ type: "chat.presence", sessionId }, connection)
    try {
      for (const id of ["a", "b", "c", "d"]) await project.publish(id, "row")
      await client.query({ type: "snapshot" })
      await Promise.all([...["a", "b", "c", "d"].map((id) => project.show(id, connection)), client.query({ type: "budgetSnapshot", sessionIds: ["d", "c", "b", "a"] })])
      await present("c")
      await project.settle()
      expect(asked()).toEqual(["a"])
      waits.find(({ ids }) => ids[0] === "a")?.answer(40)
      await project.settle()
      expect(asked()).toEqual(["a", "c"])
      // The person moves to another chat while the one before it is read.
      await present("d")
      waits.find(({ ids }) => ids[0] === "c")?.answer(40)
      await project.settle()
      expect(asked()).toEqual(["a", "c", "d"])
      // A chat that no client shows any more is not read.
      client.disconnect(connection)
      await project.show("b", new Rpc.ServerClient(2))
      waits.find(({ ids }) => ids[0] === "d")?.answer(40)
      await project.settle()
      expect(asked()).toEqual(["a", "c", "d", "b"])
      expect(waits.filter(({ wanted }) => wanted !== "now").map(({ ids, wanted }) => [ids.toSorted(), wanted])).toEqual([[["old", "older"], "rebuilt"]])
    } finally {
      await project.close()
    }
  })

  test("a chat in front that keeps working takes turns with the open chats that still wait", async () => {
    const project = rebuilding(["front", "b", "c"])
    const connection = new Rpc.ServerClient(1)
    const { waits } = project
    try {
      for (const id of ["front", "b", "c"]) await project.show(id, connection)
      await project.client.dispatch({ type: "chat.presence", sessionId: "front" }, connection)
      for (let turn = 0; turn < 5; turn++) {
        await project.settle()
        project.stored.emit([sessionSummaryFact(10 + turn, "front", "model.usage.measured", 6, {})])
        await project.settle()
        waits.findLast(({ wanted }) => wanted === "now")?.answer(40 + turn)
      }
      expect(waits.filter(({ wanted }) => wanted === "now").map(({ ids }) => ids[0]).slice(0, 5)).toEqual(["front", "b", "front", "c", "front"])
    } finally {
      await project.close()
    }
  })

  test("a shown chat follows the facts stored during the rebuild, and a failed read is asked again when the rebuild ends", async () => {
    const project = rebuilding(["one"])
    const { waits, heard } = project
    const usage = (position: number) => { project.stored.emit([sessionSummaryFact(position, "one", "model.usage.measured", 6, {})]) }
    try {
      await project.publish("one", "row")
      await project.show("one", new Rpc.ServerClient(1))
      await project.settle()
      waits[0]?.answer(40)
      await project.settle()
      usage(10)
      await project.settle()
      heard("one", "budget.updated")
      expect(waits.slice(1).map(({ ids, wanted }) => [ids, wanted])).toEqual([[["one"], "now"]])
      waits[1]?.answer(50)
      await project.settle()
      expect(heard("one", "budget.updated")).toEqual(["50"])
      usage(11)
      await project.settle()
      waits[2]?.fail()
      await project.settle()
      expect(waits.slice(3).map(({ ids, wanted }) => [ids, wanted])).toEqual([[["one"], "rebuilt"]])
      waits[3]?.answer(60)
      await project.settle()
      expect(heard("one", "budget.updated")).toEqual(["60"])
    } finally {
      await project.close()
    }
  })

  test("the viewer of an agent receives the account's exact totals, in its row and its budget", async () => {
    const project = rebuilding([], { children: ["agent"] })
    const { client, waits, heard } = project
    try {
      await project.publish("agent", "status")
      const opened = await client.query({ type: "sessionDetailSnapshot", sessionIds: ["agent"] }, { connection: new Rpc.ServerClient(1) })
      expect(reading(opened.views[0]?.view?.row)).toBe("~5")
      await project.settle()
      expect(waits.map(({ ids, wanted }) => [ids, wanted])).toEqual([[["agent"], "now"]])
      waits[0]?.answer(40)
      await project.settle()
      expect([heard("agent", "budget.updated"), heard("agent", "session_detail.changed")]).toEqual([["40"], ["40"]])
    } finally {
      await project.close()
    }
  })

  test("a baseline that is late does not mark a chat whose exact totals the executor stated already", async () => {
    const baseline = Promise.withResolvers<void>()
    const project = rebuilding(["one"], { baseline: baseline.promise })
    try {
      project.said.set("one", exact(40))
      await project.publish("one", "row")
      baseline.resolve()
      const [row] = (await project.client.query({ type: "snapshot" })).rows
      expect(reading(row)).toBe("40")
    } finally {
      baseline.resolve()
      await project.close()
    }
  })
})
