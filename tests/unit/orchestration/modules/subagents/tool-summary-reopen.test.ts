import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { attachProjectionFoldCache, openProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSessionToolSummaryReader } from "../../../../../src/orchestration/session/runtime-facts/module-tool-history.js"
import { subagentsModule } from "../../../../../src/orchestration/modules/subagents.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"
import { entriesVisited } from "../../../../helpers/entries-visited.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const directory = temporaryDirectories()
const opened: { close(): void | Promise<void> }[] = []
afterEach(async () => {
  for (const owned of opened.splice(0).toReversed()) await owned.close()
})

const parent = "parent"
function fact(sessionId: string, type: string, payload: EventStoreAppend["payload"], version = type === "tool.result.recorded" ? 3 : 1): EventStoreAppend {
  return { aggregateId: `session:${sessionId}`, sessionId, type, version, actor: "flywheel", timestamp: 10, payload }
}
const linked = (childSessionId: string, parentSessionId = parent) => fact(parentSessionId, "session.child.linked", { childSessionId, lastUpdated: "2026-01-01T00:00:00.000Z" })
const runCreated = (childRunId: string, childSessionId: string, parentToolCallId: string, parentSessionId = parent) => fact(childSessionId, "child_run.created", {
  childSessionId, childRunId, conversationId: `${childSessionId}-conversation`, parentSessionId, parentConversationId: "parent-conversation", parentToolCallId,
  persona: { name: "explorer", kind: "persona" },
  capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
  admittedModuleIds: [], skillsRevision: 1, model: "test-model", tools: ["read"], executionCwd: "/scratch", budget: { maxTurns: 3, maxTokens: 1000 }, parentDepth: 0, description: "Read history",
}, 4)
const runCompleted = (childRunId: string, childSessionId: string) => fact(childSessionId, "subagent.completed", { publications: [],
  childRunId, status: "completed", isError: false, durationMs: 10, totalTokens: 20, toolUses: 1, result: "Done", resultBytes: 4, resultSha256: "sha", resultPreview: "Done",
}, 6)

/** A parent with `settled` settled subagent calls, whose earlier process
 *  saved the pages of its runs. A new process opens the pages and measures,
 *  per phase, the store facts and requests, the page reads and their bytes,
 *  and the map entries that the reader visits. */
async function reopenCost(settled: number) {
  const root = directory("subagent-tool-summary-reopen-")
  const store: LocalSqliteEventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  opened.push(store)
  store.appendBatch(Array.from({ length: settled }, (_, index) => [
    linked(`settled-${index}`), runCreated(`settled-run-${index}`, `settled-${index}`, `call-${index}`), runCompleted(`settled-run-${index}`, `settled-${index}`),
  ]).flat())
  const foldsPath = join(root, "folds.sqlite")
  const saved = Promise.withResolvers<void>()
  const earlier = openProjectionFoldCache(foldsPath, "build", { afterFacts: 1, quietMs: 0, onPageSave: (key) => { if (key === `subagent-parent-runs:${parent}`) saved.resolve() } })
  const earlierReader = asAsyncEventReadSurface(store)
  attachProjectionFoldCache([earlierReader], earlier, "executor")
  const earlierSummaries = createSessionToolSummaryReader(earlierReader, parent, [subagentsModule])
  await earlierSummaries.replay()
  await saved.promise
  earlierSummaries.dispose()
  await earlier.close()

  const io = { reads: 0, bytes: 0 }
  const cache = openProjectionFoldCache(foldsPath, "build", {
    afterFacts: 1_000_000, quietMs: 60_000, onPageIO: (operation, bytes) => {
      if (operation !== "read") return
      io.reads += 1
      io.bytes += bytes
    },
  })
  opened.push(cache)
  const counter = countStateRequests({ ...asAsyncEventReadSurface(store) })
  // Another placement, such as the state Worker that forks a chat, opens the same pages.
  attachProjectionFoldCache([counter.reader], cache, "state")
  const summaries = createSessionToolSummaryReader(counter.reader, parent, [subagentsModule])
  const phase = async (work: () => Promise<void>) => {
    counter.take()
    io.reads = 0
    io.bytes = 0
    const visited = await entriesVisited(work, { lookups: true })
    const requests = counter.take()
    return { facts: factsRead(requests), requests: requests.length, pageReads: io.reads, pageBytes: io.bytes, visited }
  }
  const reopen = await phase(async () => { await summaries.replay() })
  const oldPage = await phase(async () => {
    const snapshot = await summaries.replay()
    for (let index = 0; index < 64; index += 1) expect(snapshot.summaries.get(`call-${index}`)).toMatchObject({ status: "completed", totalToolCount: 1 })
  })
  const launch = await phase(async () => {
    store.appendBatch([linked("live"), runCreated("live-run", "live", "live-call")])
    const snapshot = await summaries.replay()
    expect(snapshot.summaries.get("live-call")?.status).toBe("active")
    expect([...snapshot.inFlight.keys()]).toEqual(["live-call"])
  })
  const settles = await phase(async () => {
    store.append(runCompleted("live-run", "live"))
    const snapshot = await summaries.replay()
    expect(snapshot.summaries.get("live-call")?.status).toBe("completed")
    expect(snapshot.inFlight.size).toBe(0)
  })
  const steady = await phase(async () => {
    store.append(fact(parent, "tool.result.recorded", { toolUseId: "other", outcome: "ok" }))
    await summaries.replay()
  })
  summaries.dispose()
  return { reopen, oldPage, launch, settles, steady }
}

test("a reopened parent states the cards it is asked for, a new launch, and later changes with work that does not grow with its settled runs", async () => {
  const small = await reopenCost(256)
  const large = await reopenCost(1024)
  // The reopen reads only the root of the saved pages: no run fact, no run.
  expect(large.reopen).toEqual(small.reopen)
  expect(small.reopen).toMatchObject({ facts: 0, pageReads: 1 })
  for (const phase of ["oldPage", "launch", "settles", "steady"] as const) {
    expect({ phase, facts: large[phase].facts, requests: large[phase].requests }).toEqual({ phase, facts: small[phase].facts, requests: small[phase].requests })
  }
  // A card reads the path of its own key in each collection that states it:
  // its call's runs, its run, and its session totals. Four times the runs add
  // at most one branch to each path, never a read of another card's runs.
  expect(large.oldPage.pageReads - small.oldPage.pageReads).toBeLessThanOrEqual(64 * 3)
  expect(large.launch.pageReads - small.launch.pageReads).toBeLessThanOrEqual(8)
  // Once a launch's paths are read, its updates and other facts read no page.
  for (const { settles, steady } of [small, large]) expect({ settles: settles.pageReads, steady: steady.pageReads }).toEqual({ settles: 0, steady: 0 })
})

/** A parent with two settled calls beside a sibling parent with `siblings`
 *  settled calls. A first replay folds the parent cold, a second one meets
 *  only a fact of no run, and a third one sees a restart of one of its
 *  settled children beside two restarts of sibling children in the same
 *  window. Returns the facts and requests each replay cost. */
async function siblingCost(siblings: number) {
  const root = directory("subagent-tool-summary-siblings-")
  const store: LocalSqliteEventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  opened.push(store)
  const settled = (prefix: string, count: number, parentSessionId: string) => Array.from({ length: count }, (_, index) => [
    linked(`${prefix}-${index}`, parentSessionId), runCreated(`${prefix}-run-${index}`, `${prefix}-${index}`, `${prefix}-call-${index}`, parentSessionId), runCompleted(`${prefix}-run-${index}`, `${prefix}-${index}`),
  ]).flat()
  store.appendBatch([...settled("mine", 2, parent), ...settled("other", siblings, "other")])
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  const summaries = createSessionToolSummaryReader(counter.reader, parent, [subagentsModule])
  const phase = async (work: () => Promise<void>) => {
    counter.take()
    await work()
    const requests = counter.take()
    return { facts: factsRead(requests), requests: requests.length }
  }
  const cold = await phase(async () => {
    expect((await summaries.replay()).summaries.get("mine-call-1")?.status).toBe("completed")
  })
  const idle = await phase(async () => {
    store.append(fact(parent, "tool.result.recorded", { toolUseId: "other", outcome: "ok" }))
    await summaries.replay()
  })
  const restart = await phase(async () => {
    store.appendBatch([
      runCreated("other-retry-0", "other-0", "other-retry-call-0", "other"),
      runCreated("mine-retry", "mine-1", "mine-retry-call"),
      runCreated("other-retry-1", "other-1", "other-retry-call-1", "other"),
    ])
    const snapshot = await summaries.replay()
    expect(snapshot.summaries.get("mine-retry-call")?.status).toBe("active")
    expect([...snapshot.inFlight.keys()]).toEqual(["mine-retry-call"])
    expect(snapshot.summaries.get("other-retry-call-0")).toBeUndefined()
  })
  summaries.dispose()
  return { cold, idle, restart }
}

test("a parent's cold fold and later catch-ups read none of a sibling parent's settled runs and still see a restart of its own settled child", async () => {
  const few = await siblingCost(4)
  const many = await siblingCost(64)
  expect(many).toEqual(few)
  // The cold fold reads the parent's links and its two children's runs.
  expect(few.cold.facts).toBe(6)
  // A catch-up with no new run reads only the parent's new fact.
  expect(few.idle.facts).toBe(1)
  // A catch-up reads the restarts committed after its cursor wherever they
  // are: its own child's, and the two of sibling children that it drops.
  expect(few.restart.facts).toBe(3)
})

test("a parent opened from saved pages states the revision of a fold from its facts, and a new run moves it", async () => {
  const root = directory("subagent-tool-summary-revision-")
  const store: LocalSqliteEventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  opened.push(store)
  store.appendBatch(Array.from({ length: 3 }, (_, index) => [
    linked(`settled-${index}`), runCreated(`settled-run-${index}`, `settled-${index}`, `call-${index}`), runCompleted(`settled-run-${index}`, `settled-${index}`),
  ]).flat())
  const foldsPath = join(root, "folds.sqlite")
  const saved = Promise.withResolvers<void>()
  const rebuild = openProjectionFoldCache(foldsPath, "build", { afterFacts: 1, quietMs: 0, onPageSave: (key) => { if (key === `subagent-parent-runs:${parent}`) saved.resolve() } })
  const rebuildReader = asAsyncEventReadSurface(store)
  attachProjectionFoldCache([rebuildReader], rebuild, "executor")
  const rebuilt = createSessionToolSummaryReader(rebuildReader, parent, [subagentsModule])
  const rebuiltPosition = (await rebuilt.replay()).position
  await saved.promise
  rebuilt.dispose()
  await rebuild.close()

  const restore = openProjectionFoldCache(foldsPath, "build", { afterFacts: 1_000_000, quietMs: 60_000 })
  opened.push(restore)
  const restoreReader = asAsyncEventReadSurface(store)
  attachProjectionFoldCache([restoreReader], restore, "executor")
  const restored = createSessionToolSummaryReader(restoreReader, parent, [subagentsModule])
  const first = await restored.replay()
  expect(first.position).toBe(rebuiltPosition)
  expect(first.position).toBeGreaterThan(0)
  store.append(runCreated("retry-run", "settled-0", "retry-call"))
  expect((await restored.replay()).position).toBeGreaterThan(first.position)
  restored.dispose()
})
