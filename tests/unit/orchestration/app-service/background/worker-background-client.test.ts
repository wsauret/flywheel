import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { RpcServer } from "effect/rpc"
import { isAbortError } from "../../../../../src/infra/timing/abort.js"
import { errorMessage } from "../../../../../src/infra/diagnostics/error-message.js"
import { bunWorkerRunnerLayer } from "../../../../../src/infra/process/workers/bun-worker-rpc.js"
import { createProcessBackgroundClient } from "../../../../../src/orchestration/app-service/background/worker-background-client.js"
import { projectFolders } from "../../../../helpers/directories.js"
import { InThreadWorker } from "../../../../helpers/in-thread-worker.js"
import { RuntimeBackgroundRpc, RuntimeProtocolError, type RuntimeBackgroundSummaryResult } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const originalWorker = globalThis.Worker

/** A Worker whose other end runs the real background RPC server on this
 *  thread. The server answers a summary read as the test
 *  states, by default never, and answers a project release and a shutdown at
 *  once. It lists each project release, breadcrumb sweep, and tool library
 *  preparation that reaches it, and answers a preparation as the test states,
 *  by default done. */
class InThreadServerWorker extends InThreadWorker {
  static instances: InThreadServerWorker[] = []
  static summaryRead: (released: Promise<void>) => Effect.Effect<RuntimeBackgroundSummaryResult, RuntimeProtocolError> = () => Effect.never
  static released = Promise.withResolvers<void>()
  static releasedFolders: string[] = []
  static detailSessions: string[] = []
  static chatSearchStarted = Promise.withResolvers<void>()
  static chatSearchInterrupted = Promise.withResolvers<void>()
  static sweptFolders: string[] = []
  static toolLibraryPreparations = 0
  static toolLibraryPreparation: () => Effect.Effect<void, RuntimeProtocolError> = () => Effect.void
  readonly server

  constructor() {
    super()
    InThreadServerWorker.instances.push(this)
    const unused = () => Effect.die(new Error("not used in this fixture"))
    this.server = ManagedRuntime.make(RpcServer.layer(RuntimeBackgroundRpc).pipe(
      Layer.provide(RuntimeBackgroundRpc.toLayer(Effect.succeed(RuntimeBackgroundRpc.of({
        RuntimeBackgroundRecall: unused,
        RuntimeBackgroundTranscriptSearch: unused,
        // A search that never answers, so the test can withdraw it.
        RuntimeBackgroundChatSearch: () => {
          InThreadServerWorker.chatSearchStarted.resolve()
          return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { InThreadServerWorker.chatSearchInterrupted.resolve() })))
        },
        RuntimeBackgroundOutputWindow: unused,
        RuntimeBackgroundOutputRange: unused,
        RuntimeBackgroundOutputGroupChildren: unused,
        RuntimeBackgroundOutputBlockBody: unused,
        RuntimeBackgroundSessionChangeSummary: unused,
        RuntimeBackgroundSnapshot: unused,
        RuntimeBackgroundSessionSummaryImmediate: () => InThreadServerWorker.summaryRead(InThreadServerWorker.released.promise),
        RuntimeBackgroundWaitForTotals: unused,
        RuntimeBackgroundSessionDetail: (payload) => Effect.sync(() => {
          InThreadServerWorker.detailSessions.push(payload.sessionId)
          return { view: null }
        }),
        RuntimeBackgroundQueueSnapshotBatch: unused,
        RuntimeBackgroundModuleSnapshot: unused,
        RuntimeBackgroundDiscoverProjects: unused,
        RuntimeBackgroundClosedChats: unused,
        RuntimeBackgroundReleaseClosedChats: unused,
        RuntimeBackgroundModuleQuery: unused,
        RuntimeBackgroundReleaseProject: ({ stateDir }) => Effect.sync(() => {
          InThreadServerWorker.releasedFolders.push(stateDir)
          InThreadServerWorker.released.resolve()
        }),
        RuntimeBackgroundSweepBreadcrumbs: ({ stateDir }) => Effect.sync(() => { InThreadServerWorker.sweptFolders.push(stateDir) }),
        RuntimeBackgroundPrepareToolLibraries: () => {
          InThreadServerWorker.toolLibraryPreparations += 1
          return InThreadServerWorker.toolLibraryPreparation()
        },
        RuntimeBackgroundShutdown: () => Effect.void,
      })))),
      Layer.provide(RpcServer.layerProtocolWorkerRunner),
      Layer.provide(bunWorkerRunnerLayer(this.self)),
    ))
    void this.server.context()
  }
}

class InitFailingWorker extends EventTarget {
  static instances: InitFailingWorker[] = []
  static terminated = Promise.withResolvers<void>()
  terminateCount = 0
  init: unknown

  constructor() {
    super()
    InitFailingWorker.instances.push(this)
  }

  postMessage(message: unknown): void {
    if (typeof message === "object" && message !== null && "flywheel" in message && message.flywheel === "background.init") {
      this.init = message
      throw new Error("background init failed")
    }
  }

  terminate(): void {
    this.terminateCount += 1
    InitFailingWorker.terminated.resolve()
    this.dispatchEvent(new Event("close"))
  }
}

afterEach(async () => {
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: originalWorker })
  InitFailingWorker.instances = []
  InitFailingWorker.terminated = Promise.withResolvers<void>()
  await Promise.all(InThreadServerWorker.instances.splice(0).map((worker) => worker.server.dispose()))
  InThreadServerWorker.summaryRead = () => Effect.never
  InThreadServerWorker.released = Promise.withResolvers<void>()
  InThreadServerWorker.releasedFolders = []
  InThreadServerWorker.detailSessions = []
  InThreadServerWorker.chatSearchStarted = Promise.withResolvers<void>()
  InThreadServerWorker.chatSearchInterrupted = Promise.withResolvers<void>()
  InThreadServerWorker.sweptFolders = []
  InThreadServerWorker.toolLibraryPreparations = 0
  InThreadServerWorker.toolLibraryPreparation = () => Effect.void
})

describe("Worker background client", () => {
  test("detail session identity crosses the real RPC codec", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    try {
      await client.sessionDetail({ sessionId: "s1" })
      await client.sessionDetail({ sessionId: "s2" })
      expect(InThreadServerWorker.detailSessions).toEqual(["s1", "s2"])
    } finally {
      await client.close()
      await owner.dispose()
    }
  })

  test("the last client of a data folder releases it, also while another project at the same path is open", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const earlier = projectFolders("/scratch/flywheel-background-client")
    const replacement = { projectRoot: earlier.projectRoot, stateDir: projectStateDir("/scratch/flywheel-background-client-replacement") }
    const [first, second, other] = [owner.acquire(earlier), owner.acquire(earlier), owner.acquire(replacement)]

    await first.close()
    expect(InThreadServerWorker.releasedFolders).toEqual([])
    await second.close()
    expect(InThreadServerWorker.releasedFolders).toEqual([earlier.stateDir])
    await other.close()
    expect(InThreadServerWorker.releasedFolders).toEqual([earlier.stateDir, replacement.stateDir])
    await owner.dispose()
  })

  test("a withdrawn search rejects as an abort and interrupts the Worker's search", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    try {
      await client.warm()
      const withdrawal = new AbortController()
      const search = client.findChats({ query: "lead agent", exclude: [] }, withdrawal.signal).then(() => undefined, (error: unknown) => error)
      await InThreadServerWorker.chatSearchStarted.promise
      withdrawal.abort()
      expect(isAbortError(await search)).toBe(true)
      await InThreadServerWorker.chatSearchInterrupted.promise
    } finally {
      await client.close()
      await owner.dispose()
    }
  })

  test("a breadcrumb sweep and the tool library preparation run on the Worker, and neither holds a project open", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: false })

    await owner.sweepBreadcrumbs(projectStateDir("/scratch/flywheel-background-client"))
    await owner.prepareToolLibraries()
    await owner.dispose()

    expect(InThreadServerWorker.sweptFolders).toEqual([projectStateDir("/scratch/flywheel-background-client")])
    expect(InThreadServerWorker.toolLibraryPreparations).toBe(1)
  })

  test("a job that the Worker fails rejects with the failure, and a job after disposal rejects as an abort", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    InThreadServerWorker.toolLibraryPreparation = () => Effect.fail(new RuntimeProtocolError({ message: "the image decoder did not load", kind: "internal" }))
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: false })

    const failure: unknown = await owner.prepareToolLibraries().then(() => undefined, (error: unknown) => error)
    await owner.dispose()
    const late: unknown = await owner.sweepBreadcrumbs(projectStateDir("/scratch/flywheel-background-client")).then(() => undefined, (error: unknown) => error)

    expect(failure).toBeInstanceOf(RuntimeProtocolError)
    expect(errorMessage(failure)).toContain("the image decoder did not load")
    expect(isAbortError(late)).toBe(true)
    expect(InThreadServerWorker.sweptFolders).toEqual([])
  })

  test("an unused account owner has no Worker to warm or dispose", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InitFailingWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    expect(InitFailingWorker.instances).toHaveLength(0)
    await owner.dispose()
    expect(InitFailingWorker.instances).toHaveLength(0)
  })

  test("joins an allocated Worker when initialization fails", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InitFailingWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    const warming = client.warm().catch(() => undefined)

    await InitFailingWorker.terminated.promise

    expect(InitFailingWorker.instances[0]?.terminateCount).toBe(1)
    expect(InitFailingWorker.instances[0]?.init).toMatchObject({
      flywheel: "background.init",
      logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") },
    })
    await client.close()
    await owner.dispose()
    await warming
  })

  test("a call that the owner's disposal interrupts rejects as an abort, not as a failure", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    const read = client.sessionSummaryImmediate(["s1"]).then(() => undefined, (error: unknown) => error)
    await client.warm()
    await client.close()
    await owner.dispose()

    expect(isAbortError(await read)).toBe(true)
  })

  test("the Worker's refusal of a project that the client's own close released, and every later call, reject as aborts", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    InThreadServerWorker.summaryRead = (released) => Effect.promise(() => released).pipe(
      Effect.andThen(Effect.fail(new RuntimeProtocolError({ message: "Runtime background project is closing", kind: "internal" }))),
    )
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    const read = client.sessionSummaryImmediate(["s1"]).then(() => undefined, (error: unknown) => error)
    await client.warm()
    await client.close()
    const refusal = await read
    const later: unknown = await client.snapshot().then(() => undefined, (error: unknown) => error)
    await owner.dispose()

    expect(isAbortError(refusal)).toBe(true)
    expect(errorMessage(refusal)).toContain("Runtime background project is closing")
    expect(isAbortError(later)).toBe(true)
    expect(later).toMatchObject({ message: "Runtime background client is closed" })
  })

  test("the Worker's refusal of an open client stays a failure", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadServerWorker })
    InThreadServerWorker.summaryRead = () => Effect.fail(new RuntimeProtocolError({ message: "Runtime background project is closing", kind: "internal" }))
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/flywheel-background-client") }, rebuildsSummaries: true })
    const client = owner.acquire(projectFolders("/scratch/flywheel-background-client"))
    const refusal: unknown = await client.sessionSummaryImmediate(["s1"]).then(() => undefined, (error: unknown) => error)
    await client.close()
    await owner.dispose()

    expect(refusal).toBeInstanceOf(RuntimeProtocolError)
    expect(isAbortError(refusal)).toBe(false)
  })
})
