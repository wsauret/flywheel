import { afterEach, expect, spyOn, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { DebugLog, scanDebugLogFiles } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import { READ_WINDOW_SESSION_LIMIT } from "../../../../../../src/infra/diagnostics/store-read-counter.js"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { asAsyncEventReadSurface, MAX_STATE_PAGE_ROWS, type AsyncEventStateReadSurface, type EventStoreAppend } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { commandFolds, prepareCommandFolds, type CommandFold } from "../../../../../../src/orchestration/app-service/project-state/worker/command-folds.js"
import type { ProjectStateReadWorkerInit, ProjectStateWorkerInit } from "../../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { spawnProjectStateWorker } from "../../../../../../src/orchestration/app-service/project-state/project-state-worker-spawner.js"
import { createProjectStateScheduler } from "../../../../../../src/orchestration/app-service/project-state/worker/project-state-port.js"
import { runProjectStateReadWorker } from "../../../../../../src/orchestration/app-service/project-state/worker/project-state-read-service.js"
import { runProjectStateWorker } from "../../../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { createWorkflowRunReader } from "../../../../../../src/orchestration/modules/workflows/runs/run-record.js"
import { createSessionMetadataProjection, createSessionPlacementProjection, recoverSessionMetadata } from "../../../../../../src/orchestration/session/metadata/session-metadata-projection.js"
import { workflowMembershipReader } from "../../../../../../src/orchestration/session/metadata/workflow-membership.js"
import { prepareWorkspaceState } from "../../../../../../src/orchestration/workspace-state/workspace-state.js"
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js"
import { InThreadWorker } from "../../../../../helpers/in-thread-worker.js"
import { countStateRequests, factsRead } from "../../../../../helpers/state-requests.js"
import { closeFixtures, enqueue, fixture } from "../../_project-state-worker-fixture.js"

const directory = temporaryDirectories()
const opened: { close(): void | Promise<void> }[] = []
afterEach(async () => {
  for (const owned of opened.splice(0).toReversed()) await owned.close()
  await closeFixtures()
})

const at = "2026-01-01T00:00:00.000Z"
/** One member session of workflow `wf`, and the completion of a workflow of its own. */
const member = (index: number): EventStoreAppend[] => [
  { aggregateId: `session:m${index}`, sessionId: `m${index}`, type: "session.created", version: 6, actor: "flywheel", timestamp: index, payload: {
    label: `m${index}`, lastUpdated: at, lifecycleState: "inactive", createdAt: at, conversationId: `c${index}`, kind: "workflow-agent", command: "workflow-agent",
    launchedFrom: { parentSessionId: "parent", conversationId: "conversation-parent", toolUseId: `tool-${index}` },
    workflowMembership: { kind: "attempt", workflowId: "wf", attemptId: `a${index}` },
  } },
  { aggregateId: `workflow:w${index}`, sessionId: `w${index}`, type: "workflow.completed", version: 1, actor: "flywheel", timestamp: index, payload: {} },
]

function storeOf(members: number) {
  const root = directory("command-folds-")
  const store = createSqliteEventStore(join(root, "events.sqlite"))
  opened.push(store)
  store.appendBatch(Array.from({ length: members }, (_, index) => member(index)).flat())
  return { store, root }
}

/** What the commands of the state Worker read of the whole project. The sessions are listed by id, because two equal
 *  hash maps that were built in different ways differ in their nodes. */
async function commandReads(reader: AsyncEventStateReadSurface) {
  return {
    members: await workflowMembershipReader(reader).list("wf"),
    runs: await createWorkflowRunReader(reader).listForDeletion("parent"),
    placements: Object.fromEntries((await createSessionPlacementProjection(reader).replay()).bySession),
    catalog: Object.fromEntries((await createSessionMetadataProjection(reader).replay()).bySession),
  }
}

const idle = () => createProjectStateScheduler(async () => ({ result: { kind: "ok" } }))

test("after the preparation every command reads the prepared fold, no fact twice, and what a full replay folds", async () => {
  const { store } = storeOf(2 * MAX_STATE_PAGE_ROWS + 7)
  const members = 2 * MAX_STATE_PAGE_ROWS + 7
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  await prepareCommandFolds(commandFolds(counter.reader), idle().whileIdle)
  const pages = counter.take()
  // The runs, the membership, the placements, and the catalog each hold one fact for each member.
  expect(factsRead(pages)).toBe(4 * members)
  expect(Math.max(...pages.map(({ facts }) => facts))).toBe(MAX_STATE_PAGE_ROWS)

  const read = await commandReads(counter.reader)
  expect(factsRead(counter.take())).toBe(0)
  expect(read.members).toHaveLength(members)
  expect(read).toEqual(await commandReads({ ...asAsyncEventReadSurface(store) }))

  // The index of each single workflow shares the registry family of the project's run index, and more of them than the family holds do not evict it.
  const runs = createWorkflowRunReader(counter.reader)
  for (let index = 0; index < 70; index += 1) await runs.read(`w${index}`)
  expect(factsRead(counter.take())).toBe(70)
  await runs.listForDeletion("parent")
  expect(factsRead(counter.take())).toBe(0)
})

test("a command between two steps reads the pages that are left, and the preparation reads none of them again", async () => {
  const members = 3 * MAX_STATE_PAGE_ROWS
  const { store } = storeOf(members)
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  let steps = 0
  let early: Awaited<ReturnType<typeof commandReads>> | undefined
  const { whileIdle } = idle()
  await prepareCommandFolds(commandFolds(counter.reader), (step) => whileIdle(async () => {
    // A turn finds each fold. Three pages of the runs and two of the membership are folded, and the two later folds are cold.
    if (++steps === 8) early = await commandReads(counter.reader)
    return step()
  }))
  expect(early).toEqual(await commandReads({ ...asAsyncEventReadSurface(store) }))
  expect(factsRead(counter.take())).toBe(4 * members)
})

test("damaged metadata also prepares the fold that a listing recovers it from, and no turn reads more than one page", async () => {
  const members = MAX_STATE_PAGE_ROWS
  const { store } = storeOf(members)
  store.append({ aggregateId: "session:m1", sessionId: "m1", type: "session.auth.profile.selected", version: 99, actor: "flywheel", timestamp: 9, payload: {} })
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  const { whileIdle } = idle()
  const turns: number[] = []
  await prepareCommandFolds(commandFolds(counter.reader), (step) => whileIdle(async () => {
    const last = await step()
    turns.push(factsRead(counter.take()))
    // The last page of the catalog is folded, and then queued commits add more facts than two pages hold.
    if (turns.reduce((total, facts) => total + facts, 0) === 4 * members + 1) {
      store.appendBatch(Array.from({ length: 2 * members + 9 }, (_, index) => member(members + index)).flat())
    }
    return last
  }))
  expect(Math.max(...turns)).toBe(MAX_STATE_PAGE_ROWS)
  expect(await recoverSessionMetadata(counter.reader, "m1")).toMatchObject({ label: "m1" })
  expect(factsRead(counter.take())).toBe(0)
})

test("each commit after the preparation costs the same reads for any number of members and any history", async () => {
  const costs = []
  for (const members of [3, 2 * MAX_STATE_PAGE_ROWS]) {
    const { store } = storeOf(members)
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    await prepareCommandFolds(commandFolds(counter.reader), idle().whileIdle)
    counter.take()
    const changes = []
    for (let change = 0; change < 5; change += 1) {
      store.appendBatch(member(members + change))
      expect((await commandReads(counter.reader)).members).toHaveLength(members + change + 1)
      const requests = counter.take()
      changes.push({ requests: requests.length, facts: factsRead(requests) })
    }
    costs.push(changes)
  }
  expect(costs[0]).toEqual(costs[1]!)
  expect(costs[0]).toEqual(Array.from({ length: 5 }, () => ({ requests: 4, facts: 4 })))
})

/** `cache`, and a wait until it holds `folds` folds that end at `position`. The wait reads no projection, because a
 *  save gives up for a read that waits on its projection. */
function observedSaves(cache: ProjectionFoldCache) {
  const written = new Map<string, number>()
  return {
    cache: {
      ...cache,
      slot(role, key, version) {
        const slot = cache.slot(role, key, version)
        return { ...slot, async save(fold) {
          const saved = await slot.save(fold)
          if (saved) written.set(key, fold.readPosition)
          return saved
        } }
      },
    } satisfies ProjectionFoldCache,
    async holds(folds: number, position: number) {
      while ([...written.values()].filter((through) => through === position).length < folds) await Bun.sleep(1)
    },
  }
}

test("a later process prepares the folds from the cache and reads only the facts after them", async () => {
  const members = 2 * MAX_STATE_PAGE_ROWS
  const { store, root } = storeOf(members)
  const prepareOnce = async () => {
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const saves = observedSaves(openProjectionFoldCache(join(root, "folds.sqlite"), "build-a", { afterFacts: 1, quietMs: 0 }))
    attachProjectionFoldCache([counter.reader], saves.cache, "state")
    try {
      await prepareCommandFolds(commandFolds(counter.reader), idle().whileIdle)
      const facts = factsRead(counter.take())
      await saves.holds(4, store.currentPosition())
      return { facts, read: await commandReads(counter.reader) }
    } finally {
      await saves.cache.close()
    }
  }
  expect((await prepareOnce()).facts).toBe(4 * members)
  store.appendBatch(member(members))
  const later = await prepareOnce()
  // The new member's fact, once for each of the four folds.
  expect(later.facts).toBe(4)
  expect(later.read).toEqual(await commandReads({ ...asAsyncEventReadSurface(store) }))
})

/** The records of the preparation that `run` causes, at the default level. */
async function preparationRecords(run: () => Promise<void>) {
  const dir = directory("command-folds-log-")
  await Log.init({ stateDir: projectStateDir(dir), level: "INFO" })
  try {
    await run()
  } finally {
    await Log.closeGlobal()
  }
  const logs = join(dir, ".flywheel", "log")
  return [...scanDebugLogFiles(readdirSync(logs).map((name) => join(logs, name)))].filter(({ payload }) => JSON.stringify(payload).includes("command folds prepared"))
}

test("the Worker prepares after its first answer, serves every request between two steps, and records the preparation once", async () => {
  const order: string[] = []
  const stepped = Promise.withResolvers<void>()
  const exhausted = Promise.withResolvers<void>()
  let steps = 0
  const fold: CommandFold = { foldPage: async () => {
    order.push(`step ${++steps}`)
    if (steps === 1) stepped.resolve()
    return { work: steps === 1 ? "restore" : "page", state: steps === 3 ? {} : undefined }
  } }
  const records = await preparationRecords(async () => {
    const { service } = await fixture(undefined, undefined, false, false, { async *commandFolds() { yield fold; exhausted.resolve() } })
    await Bun.sleep(1)
    expect(order).toEqual([])
    const ask = (name: string) => enqueue(service, "control", { kind: "position.capture" }).then(() => { order.push(name) })
    await ask("first answer")
    expect(order).toEqual(["first answer"])
    await stepped.promise
    await Promise.all([ask("second answer"), ask("third answer")])
    expect(order.slice(0, 4)).toEqual(["first answer", "step 1", "second answer", "third answer"])
    await exhausted.promise
    // The answer comes after the step that found no further fold, which ends the preparation.
    await ask("last answer")
    await service.close()
  })
  expect(records).toMatchObject([{ payload: { completed: true, folds: 1, failed: 0, pages: 2, restoreUnits: 1 } }])
})

test("a close stops the preparation after the page that runs, and a fold that fails is skipped", async () => {
  const entered = Promise.withResolvers<void>()
  let endlessSteps = 0
  const failing: CommandFold = { foldPage: () => Promise.reject(new Error("unreadable")) }
  const endless: CommandFold = { foldPage: async () => { if (++endlessSteps === 2) entered.resolve(); return { work: "page", state: undefined } } }
  const records = await preparationRecords(async () => {
    const { service } = await fixture(undefined, undefined, false, false, { async *commandFolds() { yield failing; yield endless } })
    await enqueue(service, "control", { kind: "position.capture" })
    await entered.promise
    await service.close()
    await service.prepared
    const stepsAtClose = endlessSteps
    await Bun.sleep(2)
    expect(endlessSteps).toBe(stepsAtClose)
  })
  expect(records).toMatchObject([{ payload: { completed: false, folds: 0, failed: 1 } }])
})

test("a close of a service that no request reached ends the preparation before its first step", async () => {
  const steps: string[] = []
  const fold: CommandFold = { foldPage: async () => { steps.push("step"); return { work: "page", state: {} } } }
  const records = await preparationRecords(async () => {
    const { service } = await fixture(undefined, undefined, false, false, { async *commandFolds() { yield fold } })
    await service.close()
    await service.prepared
  })
  expect(steps).toEqual([])
  expect(records).toMatchObject([{ payload: { completed: false, folds: 0, pages: 0 } }])
})

/** The real state and read Worker entries on this thread. The first message starts the role without a clone, because it
 *  holds a port that only a transfer can carry. */
class InThreadStateWorker extends InThreadWorker {
  override postMessage(message: ProjectStateWorkerInit | ProjectStateReadWorkerInit | { readonly flywheel: "state.close" }): void {
    if (message.flywheel === "state.init") void runProjectStateWorker(this.self, message)
    else if (message.flywheel === "state.read.init") void runProjectStateReadWorker(this.self, message)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    else super.postMessage(message)
  }
}

/** Opens a state Worker over a project of `members`, whose folds are cold, and collects the preparation and the report of the state Worker's reads. */
async function openedProject(members: number) {
  await using setup = new AsyncDisposableStack()
  const RealWorker = globalThis.Worker
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadStateWorker })
  setup.defer(() => { Object.defineProperty(globalThis, "Worker", { configurable: true, value: RealWorker }) })
  const records: { readonly kind: "prepared" | "reported"; readonly payload: unknown }[] = []
  const reported = Promise.withResolvers<void>()
  setup.use(spyOn(DebugLog, "record").mockImplementation(({ type, payload }) => {
    if (JSON.stringify(payload).includes("command folds prepared")) records.push({ kind: "prepared", payload })
    if (type !== "event_store.reads.counted" || !JSON.stringify(payload).includes('"role":"state"')) return
    records.push({ kind: "reported", payload })
    reported.resolve()
  }))
  const directories = testDirectories(directory("command-folds-worker-"))
  const { dbFile, generation } = prepareWorkspaceState(directories)
  const store = createSqliteEventStore(dbFile)
  store.appendBatch(Array.from({ length: members }, (_, index) => member(index)).flat())
  store.close()
  generation.release()
  const state = setup.adopt(spawnProjectStateWorker(directories, directories.projectRoot, "worker.ts").acquire(), (client) => client.close())
  const cleanup = setup.move()
  return { state, records, reported: reported.promise, [Symbol.asyncDispose]: () => cleanup.disposeAsync() }
}

test("a read report that is due while the catalog is cold leaves every page to the preparation", async () => {
  await using project = await openedProject(READ_WINDOW_SESSION_LIMIT + 1)
  const { state, records } = project
  await Promise.all(Array.from({ length: READ_WINDOW_SESSION_LIMIT }, (_, index) => state.sessions.read(`m${index}`)))
  await project.reported
  // A replay outside the steps would fold pages of the catalog, and the step that needs the fold would wait for all of them.
  const pages = Math.ceil((READ_WINDOW_SESSION_LIMIT + 1) / MAX_STATE_PAGE_ROWS)
  expect(records).toMatchObject([
    { kind: "prepared", payload: { completed: true, folds: 4, pages: 4 * pages } },
    { kind: "reported" },
  ])
})
