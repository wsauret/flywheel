import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { buildSessionContent, type SessionContentNodeRow } from "../../../../../src/infra/substrate/session-content.js"
import type { EventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import * as sqliteStore from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import type { ProjectStateClient } from "../../../../../src/orchestration/app-service/project-state/project-state-client.js"
import type { ProjectStateSender } from "../../../../../src/orchestration/app-service/project-state/project-state-freshness.js"
import type { ProjectStateControlOperation, ProjectStateReadOperation } from "../../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { decodeProjectStateClosed, decodeProjectStateRequest, decodeProjectStateResponse, type ProjectStateReadWorkerInit, type ProjectStateResult, type ProjectStateWorkerInit } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { spawnProjectStateWorker } from "../../../../../src/orchestration/app-service/project-state/project-state-worker-spawner.js"
import { runProjectStateReadWorker } from "../../../../../src/orchestration/app-service/project-state/worker/project-state-read-service.js"
import { runProjectStateWorker } from "../../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { READ_WINDOW_SESSION_LIMIT } from "../../../../../src/infra/diagnostics/store-read-counter.js"
import { USER_INITIATED } from "../../../../../src/infra/process/container/event-loop-priority.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { InThreadWorker } from "../../../../helpers/in-thread-worker.js"

const temporary = temporaryDirectories()
const RealWorker = globalThis.Worker
const EXECUTOR = { kind: "executor" } as const
const PAGE = { maxRows: 16, maxBytes: 1024 * 1024 }

/** What happened to the Workers of the running test, in order: `state` or
 *  `read` with the control frame, the request kind, or the end. */
let events: string[] = []
let readWorkers: RealServiceWorker[] = []

/** The real state and read Workers on this thread, over the real store. The
 *  first message starts the role without a clone, because it holds a port
 *  that only a transfer can carry. */
class RealServiceWorker extends InThreadWorker {
  #role = "state"
  #closeRequested = false
  readonly #serviceClosed = new Promise<void>((resolve) => {
    this.addEventListener("message", (event) => {
      if (event instanceof MessageEvent && decodeProjectStateClosed(event.data)) resolve()
    })
  })
  override postMessage(message: ProjectStateWorkerInit | ProjectStateReadWorkerInit | { readonly flywheel: "state.close" }): void {
    if (message.flywheel === "state.read.init") {
      this.#role = "read"
      readWorkers.push(this)
    }
    events.push(`${this.#role} ${message.flywheel}`)
    if (message.flywheel === "state.close") {
      this.#closeRequested = true
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
      super.postMessage(message)
      return
    }
    message.port.addEventListener("message", (event) => {
      const operation = decodeProjectStateRequest(event.data)?.operation
      events.push(`${this.#role} ${operation?.kind === "execution.operation" ? `execution ${operation.operation.kind}` : operation?.kind}`)
    })
    if (message.flywheel === "state.init") void runProjectStateWorker(this.self, message)
    else void runProjectStateReadWorker(this.self, message)
  }

  override terminate(): void {
    events.push(`${this.#role} terminated`)
    void this.joinService().then(() => { super.terminate() })
  }

  /** Closes the service of a Worker that ends without a close request. The
   *  end of a real thread takes its connection and timer with it, but a
   *  service on this thread outlives its Worker. */
  async joinService(): Promise<void> {
    if (!this.#closeRequested) {
      this.#closeRequested = true
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
      super.postMessage({ flywheel: "state.close" })
    }
    await this.#serviceClosed
  }
}

beforeEach(() => {
  events = []
  readWorkers = []
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: RealServiceWorker })
})
afterEach(() => { Object.defineProperty(globalThis, "Worker", { configurable: true, value: RealWorker }) })

function appendOf(n: number): EventStoreAppend {
  return { aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, timestamp: n, actor: "test", payload: { n } }
}

/** One project's state acquisition. `serving` waits until the read Worker takes reads. */
async function openedState() {
  await using setup = new AsyncDisposableStack()
  setup.use(spyOn(DebugLog, "record").mockImplementation(() => {}))
  setup.use(spyOn(Log, "init").mockResolvedValue(undefined))
  setup.use(spyOn(Log, "closeGlobal").mockResolvedValue(undefined))
  const directories = testDirectories(temporary("state-reader-"))
  setup.defer(async () => { for (const worker of readWorkers) await worker.joinService() })
  const owner = spawnProjectStateWorker(directories, directories.projectRoot, "worker.ts")
  const state = setup.adopt(owner.acquire(), (client) => client.close())
  const cleanup = setup.move()
  return {
    owner, state,
    dbFile: resolveEventStoreDbFile(directories.projectRoot),
    acquire: () => cleanup.adopt(owner.acquire(), (client) => client.close()),
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}

/** The log files beside the store. The last connection to close folds and
 *  removes them, so a reader still open at the writer's close leaves them. */
function sidecars(dbFile: string): string[] {
  return [`${dbFile}-wal`, `${dbFile}-shm`].filter((file) => existsSync(file))
}

async function serving(state: ProjectStateClient): Promise<void> {
  // The read Worker opens the store in its own tasks, and the state Worker serves
  // the reads until it is ready. How many reads that takes depends on the platform.
  const deadline = performance.now() + 10_000
  while (performance.now() < deadline) {
    events = []
    await state.countByAggregate("session:s")
    if (!events.includes("read aggregate.count")) continue
    events = []
    return
  }
  throw new Error("the read Worker served no read")
}

/** Relays one request of `peer` and answers what the peer decodes. */
async function relayed(state: ProjectStateClient, operation: ProjectStateControlOperation, peer: ProjectStateSender) {
  const response = decodeProjectStateResponse(await state.relay("control", operation, 1, peer))
  if (!response) throw new Error("invalid relayed response")
  return response
}

test("each read of facts and content reaches the read Worker, answers without a head as the state Worker does, and every other request reaches the state Worker", async () => {
  await using project = await openedState()
  const { state } = project
  const nodes: SessionContentNodeRow[] = []
  const root = await buildSessionContent("stored text", async (rows) => { nodes.push(...rows) })
  await state.writer.stageSessionContentNodes("s", nodes)
  await state.writer.appendBatch([appendOf(1), appendOf(2)])
  await state.writer.putInFlight("s", "held", "k", { text: "queued" })
  await serving(state)
  const reads = {
    "facts.page": { kind: "facts.page", query: { aggregateId: "session:s" }, upperPosition: 2, ...PAGE },
    "facts.slice": { kind: "facts.slice", query: { aggregateId: "session:s", limit: 1 }, ...PAGE },
    "facts.latest-position": { kind: "facts.latest-position", type: "test.fact" },
    "facts.latest-payload": { kind: "facts.latest-payload", aggregateId: "session:s", type: "test.fact" },
    "facts.latest-by-types": { kind: "facts.latest-by-types", aggregateId: "session:s", types: ["test.fact"] },
    "in-flight.read": { kind: "in-flight.read", sessionId: "s", kinds: ["held"] },
    "in-flight.sessions": { kind: "in-flight.sessions", inFlightKind: "held" },
    "aggregate.count": { kind: "aggregate.count", aggregateId: "session:s" },
    "content.page": { kind: "content.page", references: [], ...PAGE },
    "content.node": { kind: "content.node", sessionId: "s", sha256s: [root.sha256], maxBytes: PAGE.maxBytes },
    "content.range": { kind: "content.range", sessionId: "s", reference: root, offset: 0, length: 4, maxBytes: PAGE.maxBytes },
  } satisfies { readonly [Kind in ProjectStateReadOperation["kind"]]: Extract<ProjectStateReadOperation, { kind: Kind }> }
  const readAnswers: ProjectStateResult[] = []
  for (const operation of Object.values(reads)) {
    const { head, result } = await relayed(state, operation, EXECUTOR)
    expect(head).toBeUndefined()
    readAnswers.push(result)
  }
  expect(events).toEqual(Object.keys(reads).map((kind) => `read ${kind}`))

  events = []
  const others: readonly ProjectStateControlOperation[] = [
    { kind: "position.capture" },
    { kind: "aggregate.sequence", aggregateId: "session:s" },
    { kind: "in-flight.profile", inFlightKind: "held", profileId: "p" },
    { kind: "content.proven", sessionId: "s", sha256s: [root.sha256] },
    { kind: "session.control", command: { kind: "session.read-batch", reads: [{ kind: "session.list-active" }] } },
    { kind: "append", item: { sessionId: "s", events: [{ ...appendOf(3), aggregateId: "session:other", sessionId: "other", type: "other.fact" }] } },
    { kind: "history.correct", conversationId: "none", sessionId: "s" },
    { kind: "maintenance.incremental-vacuum", pages: 1 },
  ]
  for (const operation of others) expect((await relayed(state, operation, EXECUTOR)).head, operation.kind).toBeNumber()
  await state.execution({ kind: "generation.admit", projectId: "p", generation: 1 })
  // An executor's read inside its generation wrapper travels on the execution lane, which only the state Worker serves.
  await state.execution({ kind: "execution.operation", projectId: "p", generation: 1, operation: reads["aggregate.count"] })
  expect(events).toEqual([...others.map(({ kind }) => `state ${kind}`), "state generation.admit", "state execution aggregate.count"])

  // The state Worker serves the same reads once the read Worker is gone.
  readWorkers[0]!.dispatchEvent(new Event("close"))
  events = []
  for (const [index, operation] of Object.values(reads).entries()) expect((await relayed(state, operation, EXECUTOR)).result).toEqual(readAnswers[index]!)
  expect(events).toEqual(Object.keys(reads).map((kind) => `state ${kind}`))
})

test("a read behind an unanswered control-lane write of its own sender keeps its place on the state Worker, and another sender's read does not wait", async () => {
  await using project = await openedState()
  const { state } = project
  await serving(state)
  const count = { kind: "aggregate.count", aggregateId: "session:s" } as const
  const write = state.writer.append(appendOf(1))
  const behind = state.countByAggregate("session:s")
  const other = relayed(state, count, EXECUTOR)
  expect(await behind).toBe(1)
  await Promise.all([write, other])
  expect(events.toSorted()).toEqual(["read aggregate.count", "state aggregate.count", "state append"])

  events = []
  expect(await state.countByAggregate("session:s")).toBe(1)
  expect(events).toEqual(["read aggregate.count"])

  // A maintenance peer writes on the control lane too, so its own reads keep their place behind its writes.
  events = []
  const maintenance = { kind: "maintenance" } as const
  await Promise.all([
    relayed(state, { kind: "append", item: { sessionId: "s", events: [appendOf(2)] } }, maintenance),
    relayed(state, count, maintenance).then(({ result }) => { expect(result).toEqual({ kind: "count", count: 2 }) }),
    state.countByAggregate("session:s"),
  ])
  expect(events.toSorted()).toEqual(["read aggregate.count", "state aggregate.count", "state append"])
})

test("an append that carries content is stored while a read is outstanding on the read Worker", async () => {
  const open = sqliteStore.openReadonlyEventReader
  let released = Promise.resolve()
  using _opened = spyOn(sqliteStore, "openReadonlyEventReader").mockImplementation((...args) => {
    const reader = open(...args)
    return { ...reader, snapshot: async (read) => { await released; return reader.snapshot(read) } }
  })
  await using project = await openedState()
  const { state } = project
  await serving(state)
  const release = Promise.withResolvers<void>()
  released = release.promise
  try {
    const nodes: SessionContentNodeRow[] = []
    await buildSessionContent("an image", async (rows) => { nodes.push(...rows) })
    const outstanding = state.countByAggregate("session:s")
    await state.writer.append({ ...appendOf(1), sessionContentNodes: nodes })
    expect(events).toEqual(["read aggregate.count", "state content.proven", "state content.stage", "state append"])
    release.resolve()
    expect(await outstanding).toBe(1)
  } finally { release.resolve() }
})

test("the report of a full window names its sessions after the read that filled it, and gives way to a read that arrives", async () => {
  const open = sqliteStore.openReadonlyEventReader
  const work: string[] = []
  let arrive = () => {}
  using _opened = spyOn(sqliteStore, "openReadonlyEventReader").mockImplementation((...args) => {
    const reader = open(...args)
    return {
      ...reader,
      async snapshot(read) {
        work.push("read starts")
        try { return await reader.snapshot(read) } finally { work.push("read ends") }
      },
      readTolerant(query) {
        if (query?.types?.includes("session.created")) {
          work.push("lookup")
          arrive()
        }
        return reader.readTolerant(query)
      },
    }
  })
  await using project = await openedState()
  const { state } = project
  const ids = Array.from({ length: READ_WINDOW_SESSION_LIMIT }, (_, index) => `s-${index}`)
  await state.writer.appendBatch(ids.map((id) => ({ ...appendOf(1), aggregateId: `session:${id}`, sessionId: id })))
  await serving(state)
  work.length = 0
  const arrived = Promise.withResolvers<number>()
  arrive = () => {
    arrive = () => {}
    arrived.resolve(state.countByAggregate("session:s-0"))
  }
  const readEach = (sessionIds: readonly string[]) => state.readSlice({ aggregateIds: sessionIds.map((id) => `session:${id}`), types: ["test.fact"], limitPerAggregate: 1, limit: sessionIds.length })
  for (let start = 0; start < ids.length; start += 250) await readEach(ids.slice(start, start + 250))
  expect(await arrived.promise).toBe(1)
  await state.close()
  const fills = Array.from({ length: ids.length / 250 }, () => ["read starts", "read ends"]).flat()
  expect(work.slice(0, fills.length + 1)).toEqual([...fills, "lookup"])
  const servedDuring = work.indexOf("read starts", fills.length)
  expect(work[servedDuring + 1]).toBe("read ends")
  expect(work.lastIndexOf("lookup")).toBeGreaterThan(servedDuring)
})

test("the read Worker opens the store after the state Worker's first answer and closes before it, in each generation", async () => {
  await using project = await openedState()
  let state = project.state
  for (let generation = 1; generation <= 2; generation += 1) {
    if (generation > 1) state = project.acquire()
    expect(events).toEqual(["state state.init"])
    // Until the read Worker has the store open, the state Worker serves the reads.
    expect(await state.countByAggregate("session:s")).toBe(0)
    expect(events).toEqual(["state state.init", "state aggregate.count", "read state.read.init"])
    await serving(state)
    await state.close()
    expect(events).toEqual(["read state.close", "read terminated", "state state.close", "state terminated"])
    expect(sidecars(project.dbFile)).toEqual([])
    events = []
  }
  expect(readWorkers).toHaveLength(2)
})

test("a close that comes while the read Worker still opens the store ends it without a close request, before the state Worker closes", async () => {
  await using project = await openedState()
  await project.state.capturePosition()
  await project.state.close()
  expect(events.slice(2)).toEqual(["read state.read.init", "read terminated", "state state.close", "state terminated"])
  expect(sidecars(project.dbFile)).toEqual([])
})

test("a read Worker that fails hands its unanswered reads to the state Worker, which serves every later read", async () => {
  await using project = await openedState()
  const { state } = project
  await state.writer.append(appendOf(1))
  await serving(state)
  const reads = [state.countByAggregate("session:s"), state.readSlice({ aggregateId: "session:s", limit: 1 }).then(({ facts }) => facts.length)]
  readWorkers[0]!.dispatchEvent(new ErrorEvent("error", { message: "out of memory" }))
  expect(await Promise.all(reads)).toEqual([1, 1])
  events = []
  expect(await state.countByAggregate("session:s")).toBe(1)
  expect(events).toEqual(["state aggregate.count"])
  expect(readWorkers).toHaveLength(1)
})

test("a storage fault of the read connection reaches no reader: the state Worker answers that read", async () => {
  const open = sqliteStore.openReadonlyEventReader
  using _opened = spyOn(sqliteStore, "openReadonlyEventReader").mockImplementation((...args) => ({
    ...open(...args),
    sessionsWithInFlight() { throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_READ" }) },
  }))
  await using project = await openedState()
  const { state } = project
  await state.writer.putInFlight("s", "held", "k", {})
  await serving(state)
  expect(await Promise.all([state.sessionsWithInFlight("held"), state.countByAggregate("session:s")])).toEqual([["s"], 0])
  events = []
  expect(await state.sessionsWithInFlight("held")).toEqual(["s"])
  expect(events).toEqual(["state in-flight.sessions"])
})

test("a request reads one snapshot, although a commit lands between two of its statements", async () => {
  const open = sqliteStore.openReadonlyEventReader
  let commitBetween = () => {}
  using _opened = spyOn(sqliteStore, "openReadonlyEventReader").mockImplementation((...args) => {
    const reader = open(...args)
    return { ...reader, foldEvidence(...scope) {
      const evidence = reader.foldEvidence(...scope)
      commitBetween()
      return evidence
    } }
  })
  await using project = await openedState()
  const { state } = project
  await state.writer.append(appendOf(1))
  await serving(state)
  const foreign = sqliteStore.createSqliteEventStore(project.dbFile)
  try {
    commitBetween = () => { foreign.append(appendOf(2)) }
    const page = await state.readPage({ aggregateId: "session:s" }, undefined, 0, true, "deferred", { anchorAt: 0 })
    expect(events).toEqual(["read facts.page"])
    expect({ evidence: page.foldEvidence?.head, upper: page.upperPosition, facts: page.facts.length }).toEqual({ evidence: 1, upper: 1, facts: 1 })
    commitBetween = () => {}
    // The next request reads the commit that the last one could not see.
    expect(await state.countByAggregate("session:s")).toBe(2)
  } finally { foreign.close() }
})

/** Loads the read Worker's entry, then answers the scheduling class of its thread. */
const ENTRY_CLASS = `
import { dlopen } from "bun:ffi"
import ${JSON.stringify(new URL("../../../../../src/orchestration/app-service/project-state/worker/project-state-read-worker.ts", import.meta.url).href)}
const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", { qos_class_self: { args: [], returns: "u32" } })
postMessage(symbols.qos_class_self())
`

test.skipIf(process.platform !== "darwin")("the read Worker's entry schedules its loop ahead of tool commands", async () => {
  const url = URL.createObjectURL(new Blob([ENTRY_CLASS], { type: "application/typescript" }))
  const worker = new RealWorker(url)
  try {
    const scheduled = await new Promise<number>((resolve, reject) => {
      worker.addEventListener("message", (event) => { resolve(event.data) }, { once: true })
      worker.addEventListener("error", (event) => { reject(new Error(event.message)) }, { once: true })
    })
    expect(scheduled).toBe(USER_INITIATED)
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
})
