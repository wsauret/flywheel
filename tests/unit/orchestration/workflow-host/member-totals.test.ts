import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { asAsyncEventReadSurface, CorruptEventRowError, type AsyncEventStateReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { advanceWorkflowMemberTotals, readHeldWorkflowMemberTotals, readWorkflowMemberDurations, readWorkflowMemberEvidence, readWorkflowMemberTotals, readWorkflowTotalsAggregates, readWorkflowUsage } from "../../../../src/orchestration/workflow-host/member-totals.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { countStateRequests, factsRead } from "../../../helpers/state-requests.js"
import { createdFact, memberCreated, sessionSummaryFact, usageFact } from "../../../fixtures/session-summary-history.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()
const opened: { close(): void | Promise<void> }[] = []
afterEach(async () => {
  for (const owned of opened.splice(0).toReversed()) await owned.close()
})

/** Every durable read through `reader`, by aggregate, or `*` for a read across aggregates. */
function countingReader(reader: AsyncEventStateReadSurface) {
  const reads: string[] = []
  const rows: StoredFact[] = []
  const contentModes: (string | undefined)[] = []
  return {
    reads, rows, contentModes,
    reader: {
      ...reader,
      readSlice: (query, tolerant) => { reads.push(query.aggregateId ?? "*"); return reader.readSlice(query, tolerant) },
      readPage: async (query, upper, after, tolerant, content) => {
        reads.push(query.aggregateId ?? "*")
        contentModes.push(content)
        const page = await reader.readPage(query, upper, after, tolerant, content)
        rows.push(...page.facts.filter((fact): fact is StoredFact => !(fact instanceof Error)))
        return page
      },
      readLatestByAggregateAndTypes: (aggregateId, types) => { reads.push(aggregateId); return reader.readLatestByAggregateAndTypes(aggregateId, types) },
    } satisfies AsyncEventStateReadSurface,
  }
}

function append(store: LocalSqliteEventStore, { position: _position, id: _id, seq: _seq, ...fact }: StoredFact): void {
  store.append(fact)
}

/** A workflow `wf` launched from chat `chat`, with `members` agents that each committed one usage entry. */
function workflowWithMembers(members: number) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("workflow-usage-"))))
  append(store, createdFact(0, "chat", "chat"))
  for (let index = 0; index < members; index++) {
    append(store, memberCreated(`m${index}`, "wf", "chat"))
    append(store, usageFact(0, `m${index}`, `m${index}-initial`))
  }
  return store
}

/** Three workflows of two members each, in which every member commits usage,
 *  a tool call, model evidence, and its active time. Both members of
 *  `wf-tool` hold an unreadable tool row and both members of `wf-usage` an
 *  unreadable budget row, the second member's earlier in its own history.
 *  `interleave` commits the members' facts round robin instead of one member
 *  after another, so the second member's row comes first by position. */
function workflowsWithActivity(interleave: boolean) {
  const file = resolveEventStoreDbFile(projectStateDir(temporary("workflow-activity-")))
  const store = createSqliteEventStore(file)
  append(store, createdFact(0, "chat", "chat"))
  const workflows = { wf: ["a0", "a1"], "wf-tool": ["t0", "t1"], "wf-usage": ["u0", "u1"] }
  const members = Object.entries(workflows).flatMap(([workflowId, ids]) => ids.map((id) => ({ id, workflowId })))
  for (const { id, workflowId } of members) append(store, memberCreated(id, workflowId, "chat"))
  const fact = (id: string, type: string, payload: StoredFact["payload"], timestamp = 1) => () => store.append({ aggregateId: `session:${id}`, sessionId: id, type, version: type === "tool.input.completed" ? 2 : 1, actor: type === "session.duration.recorded" ? "flywheel" : "agent", timestamp, payload })
  const call = (id: string, toolUseId: string) => fact(id, "tool.input.completed", { toolUseId, providerCallId: toolUseId, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false })
  const steps = members.map(({ id }, index) => [
    () => append(store, usageFact(0, id, `${id}-first`, index + 1)),
    call(id, `${id}-call`),
    ...(id === "t1" ? [call(id, "t1-unreadable-call")] : []),
    ...(id === "u1" ? [() => append(store, usageFact(0, id, "u1-unreadable-usage"))] : []),
    fact(id, "model.requested", {}, 100 + index),
    fact(id, "session.duration.recorded", { accumulatedActiveMs: 1_000 * (index + 1) }),
    () => append(store, usageFact(0, id, `${id}-second`, 10)),
    ...(id === "t0" ? [call(id, "t0-unreadable-call")] : []),
    ...(id === "u0" ? [() => append(store, usageFact(0, id, "u0-unreadable-usage"))] : []),
    fact(id, "session.duration.recorded", { accumulatedActiveMs: 5_000 * (index + 1) }),
  ])
  const rounds = Math.max(...steps.map((owned) => owned.length))
  if (interleave) for (let round = 0; round < rounds; round++) for (const owned of steps) owned[round]?.()
  else for (const owned of steps) for (const step of owned) step()
  const db = new Database(file)
  try {
    db.run("UPDATE event SET payload = '{' WHERE json_extract(payload, '$.toolUseId') LIKE '%unreadable%' OR json_extract(payload, '$.budgetStreamId') LIKE '%unreadable%'")
  } finally { db.close() }
  return store
}

describe("readWorkflowUsage", () => {
  it("seeds each owner with its own reads, never one scan across owners", async () => {
    const coldReads = async (members: number) => {
      const store = workflowWithMembers(members)
      try {
        const counter = countStateRequests(asAsyncEventReadSurface(store))
        const totals = await readWorkflowMemberTotals(counter.reader, "wf")
        expect(totals.policy.totalCost).toBe(members * 2)
        expect(totals.display.totalInputTokens).toBe(members * 100)
        const requests = counter.take()
        expect(requests.filter(({ query }) => query?.aggregateIds !== undefined)).toEqual([])
        return requests.length
      } finally { store.close() }
    }
    // One page for each added member.
    expect(await coldReads(20) - await coldReads(2)).toBe(18)
  })

  it("starts no owner read after one owner's read fails", async () => {
    const readsAfterRefusal = async (members: number) => {
      const store = workflowWithMembers(members)
      try {
        let refused = false
        let late = 0
        const base = asAsyncEventReadSurface(store)
        const reader: typeof base = {
          ...base,
          readPage: (query, ...rest) => {
            if (query.aggregateId === "session:m0") {
              refused = true
              return Promise.reject(new Error("refused"))
            }
            if (refused && query.aggregateId?.startsWith("session:")) late++
            return base.readPage(query, ...rest)
          },
        }
        await expect(readWorkflowMemberTotals(reader, "wf")).rejects.toThrow("refused")
        return late
      } finally { store.close() }
    }
    // A refusal stops the seed, so the reads after it do not grow with the owners left.
    expect(await readsAfterRefusal(60)).toBe(await readsAfterRefusal(20))
  })

  it("seeds the same figures and failures whatever order the members' facts interleave in", async () => {
    const figures = async (interleave: boolean) => {
      const store = workflowsWithActivity(interleave)
      try {
        const reader = asAsyncEventReadSurface(store)
        const totals = await readWorkflowMemberTotals(reader, "wf")
        // The first failing owner in owner order names the failure.
        const failed = async (read: Promise<unknown>) => read.then(() => undefined, (error: unknown) => error instanceof CorruptEventRowError ? error.sessionId : error)
        return {
          failures: { tool: await failed(readWorkflowMemberTotals(reader, "wf-tool")), usage: await failed(readWorkflowUsage(reader, "wf-usage")) },
          wf: { policy: totals.policy, display: totals.display, toolCount: totals.toolCount, durations: [...totals.durations.bySession].sort(), evidence: (await readWorkflowMemberEvidence(reader, "wf"))?.timestamp },
          "wf-tool": { usage: await readWorkflowUsage(reader, "wf-tool"), durations: [...await readWorkflowMemberDurations(reader, "wf-tool")].sort(), evidence: (await readWorkflowMemberEvidence(reader, "wf-tool"))?.timestamp },
        }
      } finally { store.close() }
    }
    const blocked = await figures(false)
    expect(blocked).toMatchObject({
      failures: { tool: "t0", usage: "u0" },
      wf: { policy: { totalCost: 23 }, toolCount: 2, durations: [["a0", 5_000], ["a1", 10_000]], evidence: 101 },
      "wf-tool": { usage: { policy: { totalCost: 27 } }, durations: [["t0", 15_000], ["t1", 20_000]], evidence: 103 },
    })
    expect(await figures(true)).toEqual(blocked)
  })

  it("reads each committed fact once across held workflows without loading tool content", async () => {
    const rowsPerChange = async (workflows: number) => {
      const store = workflowWithMembers(1)
      try {
        for (let index = 0; index < workflows; index++) {
          append(store, memberCreated(`held-${index}`, `wf-${index}`, "chat"))
          append(store, usageFact(0, `held-${index}`, `initial-${index}`))
        }
        const counted = countingReader(asAsyncEventReadSurface(store))
        for (let index = 0; index < workflows; index++) await readWorkflowUsage(counted.reader, `wf-${index}`)
        counted.rows.length = 0
        counted.contentModes.length = 0
        append(store, usageFact(0, "m0", "unrelated"))
        for (let index = 0; index < workflows; index++) await readWorkflowUsage(counted.reader, `wf-${index}`)
        store.append({ aggregateId: "session:m0", sessionId: "m0", type: "model.requested", version: 1, actor: "agent", timestamp: 1000, payload: {} })
        for (let index = 0; index < workflows; index++) await readWorkflowUsage(counted.reader, `wf-${index}`)
        append(store, usageFact(0, "held-0", "changed"))
        for (let index = 0; index < workflows; index++) {
          const usage = await readWorkflowUsage(counted.reader, `wf-${index}`)
          expect(usage.display.totalCost).toBe(index === 0 ? 4 : 2)
        }
        expect(counted.contentModes.every(mode => mode === "deferred")).toBe(true)
        return counted.rows.length
      } finally { store.close() }
    }
    // The three facts committed after the seed, each read once whatever the
    // number of held workflows, including the two that no held workflow owns.
    expect(await rowsPerChange(2)).toBe(3)
    expect(await rowsPerChange(20)).toBe(3)
  })
  it("reads no store fact while it holds no workflow, and a later first read still counts every member", async () => {
    const store = workflowWithMembers(3)
    try {
      const counted = countingReader(asAsyncEventReadSurface(store))
      expect(await readHeldWorkflowMemberTotals(counted.reader, "wf")).toBeUndefined()
      append(store, memberCreated("m3", "wf", "chat"))
      append(store, usageFact(0, "m3", "late"))
      expect(await advanceWorkflowMemberTotals(counted.reader)).toEqual([])
      expect(counted.reads).toEqual([])
      expect((await readWorkflowUsage(counted.reader, "wf")).display.totalCost).toBe(8)
      expect((await readHeldWorkflowMemberTotals(counted.reader, "wf"))?.display.totalCost).toBe(8)
    } finally { store.close() }
  })
  it("retains usage movement observed by a totals read until one notification consumes it", async () => {
    const store = workflowWithMembers(1)
    try {
      append(store, memberCreated("other", "other-wf", "chat"))
      const reader = asAsyncEventReadSurface(store)
      await readWorkflowUsage(reader, "wf")
      await readWorkflowUsage(reader, "other-wf")
      append(store, usageFact(0, "m0", "changed"))
      expect((await readWorkflowUsage(reader, "wf")).display.totalCost).toBe(4)
      expect(await advanceWorkflowMemberTotals(reader)).toEqual(["wf"])
      expect(await advanceWorkflowMemberTotals(reader)).toEqual([])
    } finally { store.close() }
  })

  it.each(["{", "{}"])("isolates an unreadable budget row (%s) to its workflow while healthy totals advance", async (payload) => {
    const root = temporary("workflow-corrupt-usage-")
    const file = resolveEventStoreDbFile(projectStateDir(root))
    const store = createSqliteEventStore(file)
    try {
      append(store, createdFact(0, "chat", "chat"))
      for (const id of ["damaged", "healthy"]) {
        append(store, memberCreated(id, `wf-${id}`, "chat"))
        append(store, usageFact(0, id, "initial"))
      }
      const counted = countingReader(asAsyncEventReadSurface(store))
      for (const id of ["damaged", "healthy"]) await readWorkflowUsage(counted.reader, `wf-${id}`)
      append(store, usageFact(0, "damaged", "before-damage"))
      append(store, usageFact(0, "damaged", "unreadable"))
      const db = new Database(file)
      try {
        db.run("UPDATE event SET payload = ? WHERE aggregate_id = ? AND type = ? AND position = (SELECT MAX(position) FROM event)", [payload, "session:damaged", "model.usage.measured"])
      } finally { db.close() }
      append(store, usageFact(0, "healthy", "changed", 7))
      expect((await readWorkflowUsage(counted.reader, "wf-healthy")).display.totalCost).toBe(9)
      await expect(readWorkflowUsage(counted.reader, "wf-damaged")).rejects.toThrow()
      expect(await advanceWorkflowMemberTotals(counted.reader)).toEqual(["wf-healthy"])
      counted.rows.length = 0
      append(store, usageFact(0, "healthy", "later", 3))
      expect((await readWorkflowUsage(counted.reader, "wf-healthy")).display.totalCost).toBe(12)
      expect(counted.rows).toHaveLength(1)
      await expect(readWorkflowMemberTotals(counted.reader, "wf-damaged")).rejects.toThrow()
      // Deleting another member rebuilds the damaged workflow, which rereads its unreadable row.
      append(store, memberCreated("damaged-2", "wf-damaged", "chat"))
      store.append({ aggregateId: "session:damaged-2", sessionId: "damaged-2", type: "session.deleted", version: 1, actor: "flywheel", timestamp: 1, payload: { lastUpdated: "2026-01-01T00:00:00.000Z" } })
      append(store, usageFact(0, "healthy", "after-rebuild", 5))
      expect((await readWorkflowUsage(counted.reader, "wf-healthy")).display.totalCost).toBe(17)
      await expect(readWorkflowUsage(counted.reader, "wf-damaged")).rejects.toThrow()
    } finally { store.close() }
  })
  it("issues the same state requests per advance whatever the number of member owners", async () => {
    const requestsPerAdvance = async (members: number) => {
      const store = workflowWithMembers(members)
      try {
        const counter = countStateRequests(asAsyncEventReadSurface(store))
        await readWorkflowUsage(counter.reader, "wf")
        counter.take()
        const perAdvance: unknown[] = []
        for (let change = 0; change < 10; change++) {
          append(store, usageFact(0, `m${change % members}`, `change-${change}`))
          const usage = await readWorkflowUsage(counter.reader, "wf")
          perAdvance.push(counter.take().map(({ method, query, facts }) => ({ method, query, facts })))
          expect(usage.display.totalCost).toBe((members + change + 1) * 2)
          expect(usage.policy.totalInputTokens).toBe((members + change + 1) * 100)
        }
        return perAdvance
      } finally {
        store.close()
      }
    }
    // Two hundred members exceeds the sixty-four projections the registry holds per family.
    expect(await requestsPerAdvance(200)).toEqual(await requestsPerAdvance(2))
  })

  it("advances to the totals that a full fold reads after interleaved facts of three members", async () => {
    const store = workflowWithMembers(3)
    try {
      append(store, createdFact(0, "outsider", "subagent", "chat"))
      const call = (sessionId: string, toolUseId: string) => store.append({
        aggregateId: `session:${sessionId}`, sessionId, type: "tool.input.completed", version: 2, actor: "agent", timestamp: 2,
        payload: { toolUseId, providerCallId: toolUseId, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false },
      })
      const duration = (sessionId: string, accumulatedActiveMs: number) => store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "session.duration.recorded", version: 1, actor: "flywheel", timestamp: 3, payload: { accumulatedActiveMs } })
      const advanced = asAsyncEventReadSurface(store)
      await readWorkflowMemberTotals(advanced, "wf")
      const steps = [
        () => { call("m0", "a"); append(store, usageFact(0, "outsider", "o1", 11)); call("m2", "b") },
        () => { append(store, usageFact(0, "m1", "u1", 5)); call("outsider", "c"); duration("m0", 1_000) },
        () => { duration("m2", 2_000); append(store, usageFact(0, "m0", "u2", 3)); call("m1", "d"); duration("outsider", 9_000) },
      ]
      for (const step of steps) {
        step()
        await readWorkflowMemberTotals(advanced, "wf")
      }
      const figures = async (reader: typeof advanced) => {
        const totals = await readWorkflowMemberTotals(reader, "wf")
        return { policy: totals.policy, display: totals.display, toolCount: totals.toolCount, durations: [...totals.durations.bySession].sort(), evidence: await readWorkflowMemberEvidence(reader, "wf") }
      }
      const full = await figures(asAsyncEventReadSurface(store))
      expect(full).toMatchObject({ policy: { totalCost: 14 }, toolCount: 3, durations: [["m0", 1_000], ["m2", 2_000]] })
      expect(await figures(advanced)).toEqual(full)
    } finally {
      store.close()
    }
  })

  it("adds a late member's usage and subtracts it on deletion", async () => {
    const store = workflowWithMembers(2)
    try {
      const reader = asAsyncEventReadSurface(store)
      expect((await readWorkflowUsage(reader, "wf")).policy.totalCost).toBe(4)
      append(store, memberCreated("late", "wf", "chat"))
      append(store, usageFact(0, "late", "late-initial", 5))
      expect(await readWorkflowUsage(reader, "wf")).toMatchObject({ policy: { totalCost: 9 }, display: { totalCost: 9 } })
      store.append({ aggregateId: "session:late", sessionId: "late", type: "session.deleted", version: 1, actor: "flywheel", timestamp: 1, payload: { lastUpdated: "2026-01-01T00:00:00.000Z" } })
      expect(await readWorkflowUsage(reader, "wf")).toMatchObject({ policy: { totalCost: 4 }, display: { totalCost: 4 } })
    } finally {
      store.close()
    }
  })

  it("keeps usage known when a member's tool fact cannot be read", async () => {
    const store = workflowWithMembers(2)
    try {
      const reader = asAsyncEventReadSurface(store)
      const call = (toolUseId: string, payload: { readonly executionMode?: string } = {}) => store.append({
        aggregateId: "session:m0", sessionId: "m0", type: "tool.input.completed", version: 2, actor: "agent", timestamp: 1,
        payload: { toolUseId, providerCallId: toolUseId, providerToolName: "read", modelRequestId: "request-1", toolName: "read", input: {}, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, ...payload },
      })
      call("first")
      expect((await readWorkflowMemberTotals(reader, "wf")).toolCount).toBe(1)
      call("unreadable", { executionMode: "sideways" })
      await expect(readWorkflowMemberTotals(reader, "wf")).rejects.toThrow()
      expect((await readWorkflowUsage(reader, "wf")).display.totalCost).toBe(4)
      // A fold that seeds over the same fact keeps usage known too.
      const seeded = asAsyncEventReadSurface(store)
      await expect(readWorkflowMemberTotals(seeded, "wf")).rejects.toThrow()
      expect((await readWorkflowUsage(seeded, "wf")).display.totalCost).toBe(4)
    } finally {
      store.close()
    }
  })

  it("keeps a member's earlier time and known usage past a duration row this build cannot read", async () => {
    const store = workflowWithMembers(2)
    try {
      const duration = (version: number, accumulatedActiveMs: number) => store.append({ aggregateId: "session:m0", sessionId: "m0", type: "session.duration.recorded", version, actor: "flywheel", timestamp: 1, payload: { accumulatedActiveMs } })
      const reader = asAsyncEventReadSurface(store)
      duration(1, 5_000)
      expect((await readWorkflowMemberTotals(reader, "wf")).durations.bySession.get("m0")).toBe(5_000)
      // A newer build wrote this row.
      duration(99, 9_000)
      const advanced = await readWorkflowMemberTotals(reader, "wf")
      expect({ time: advanced.durations.bySession.get("m0"), cost: advanced.display.totalCost }).toEqual({ time: 5_000, cost: 4 })
      // A fold that seeds over the same rows keeps them too.
      const seeded = await readWorkflowMemberTotals(asAsyncEventReadSurface(store), "wf")
      expect({ time: seeded.durations.bySession.get("m0"), cost: seeded.display.totalCost }).toEqual({ time: 5_000, cost: 4 })
    } finally {
      store.close()
    }
  })
})

const UPDATED = "2026-01-01T00:00:00.000Z"

function appendAll(store: LocalSqliteEventStore, facts: readonly StoredFact[]): void {
  store.appendBatch(facts.map(({ position: _position, id: _id, seq: _seq, ...fact }) => fact))
}

/** A workflow `wf` launched from `chat`, with members `m0`, `m1`, and `r0`,
 *  whose session a conversion retired, and a session of each kind that the
 *  launch tree holds under them, then `unrelated` subagents of another chat.
 *  `OWNERS` names the aggregates of its totals. */
function workflowTree(unrelated = 0) {
  const root = temporary("workflow-tree-")
  const file = resolveEventStoreDbFile(projectStateDir(root))
  const store = createSqliteEventStore(file)
  opened.push(store)
  const adopted = (sessionId: string, parentId: string) => sessionSummaryFact(0, sessionId, "session.ownership.adopted", 1, {
    parentSessionId: parentId, parentConversationId: `${parentId}-conversation`, toolUseId: `adopt-${sessionId}`, lastUpdated: UPDATED,
  })
  appendAll(store, [
    createdFact(0, "chat", "chat"),
    ...["m0", "m1", "r0"].map((id) => memberCreated(id, "wf", "chat")),
    createdFact(0, "s0", "subagent", "m0"),
    createdFact(0, "s00", "subagent", "s0"),
    createdFact(0, "r0s", "subagent", "r0"),
    // A chat is never a descendant, nor is what it launched.
    createdFact(0, "c0", "chat", "m0"),
    createdFact(0, "c0s", "subagent", "c0"),
    // A deleted session leaves, and so does what it launched.
    createdFact(0, "gone", "subagent", "m1"),
    createdFact(0, "orphan", "subagent", "gone"),
    sessionSummaryFact(0, "gone", "session.deleted", 1, { lastUpdated: UPDATED }),
    createdFact(0, "adoptee", "subagent", "chat"),
    adopted("adoptee", "m1"),
    createdFact(0, "moved", "subagent", "m1"),
    adopted("moved", "chat"),
    // No rule reads this creation, and a damaged row removes its session.
    { ...createdFact(0, "broken", "subagent", "m0"), version: 99 },
    createdFact(0, "damaged", "subagent", "m0"),
    adopted("damaged", "m0"),
    ...Array.from({ length: unrelated }, (_, index) => createdFact(0, `u${index}`, "subagent", "elsewhere")),
  ])
  const db = new Database(file)
  try {
    db.run("UPDATE event SET payload = '{' WHERE json_extract(payload, '$.toolUseId') = 'adopt-damaged'")
  } finally { db.close() }
  return { store, root }
}
const OWNERS = ["workflow:wf", ...["m0", "m1", "r0", "s0", "s00", "r0s", "adoptee"].map((id) => `session:${id}`)].sort()

const sortedOwners = async (reader: AsyncEventStateReadSurface) => [...await readWorkflowTotalsAggregates(reader, "wf")].sort()

/** `cache`, and a wait until every fold that it was asked to save is written. */
function savingCache(cache: ProjectionFoldCache) {
  const unwritten = new Set<string>()
  const observed: ProjectionFoldCache = {
    ...cache,
    slot(role, key, version) {
      const slot = cache.slot(role, key, version)
      return {
        ...slot,
        folded(facts, foldMs, save) {
          unwritten.add(key)
          slot.folded(facts, foldMs, save)
        },
        async save(fold) {
          const written = await slot.save(fold)
          if (written) unwritten.delete(key)
          return written
        },
      }
    },
  }
  opened.push(observed)
  return {
    cache: observed,
    async saved() {
      while (unwritten.size > 0) await Bun.sleep(1)
    },
  }
}

describe("readWorkflowTotalsAggregates", () => {
  it("names every member, and each session that is not a chat which they launched, past retirement, adoption, deletion, and damage", async () => {
    const { store } = workflowTree()
    expect(await sortedOwners(asAsyncEventReadSurface(store))).toEqual(OWNERS)
  })

  it("names a workflow's owners on a new build from the folds that an earlier build saved, reading no history", async () => {
    const { store, root } = workflowTree(50)
    const build = (identity: string) => {
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      const saving = savingCache(openProjectionFoldCache(join(root, "folds.sqlite"), identity, { afterFacts: 1, quietMs: 0 }))
      attachProjectionFoldCache([counter.reader], saving.cache, "executor")
      return { counter, saved: saving.saved }
    }
    const first = build("build-a")
    expect(await sortedOwners(first.counter.reader)).toEqual(OWNERS)
    await first.saved()
    appendAll(store, [memberCreated("late", "wf", "chat")])
    const next = build("build-b")
    expect(await sortedOwners(next.counter.reader)).toEqual([...OWNERS, "session:late"].sort())
    // The late member's creation, once for the membership and once for the launch tree.
    expect(factsRead(next.counter.take())).toBe(2)
  })

  it("reads no fact of unrelated sessions' activity to name a held workflow's owners, whatever their number", async () => {
    const factsPerLookup = async (unrelated: number) => {
      const { store } = workflowTree(unrelated)
      const counter = countStateRequests(asAsyncEventReadSurface(store))
      expect(await sortedOwners(counter.reader)).toEqual(OWNERS)
      counter.take()
      appendAll(store, Array.from({ length: unrelated }, (_, index) => sessionSummaryFact(0, `u${index}`, "session.lifecycle.changed", 1, { lifecycleState: "active", lastUpdated: UPDATED })))
      expect(await sortedOwners(counter.reader)).toEqual(OWNERS)
      return factsRead(counter.take())
    }
    expect(await factsPerLookup(2_000)).toBe(await factsPerLookup(200))
  })
})
