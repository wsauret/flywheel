import { describe, expect, spyOn, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { errorMessage } from "../../../../src/infra/diagnostics/error-message.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import * as crashPolicy from "../../../../src/infra/process/crash-policy.js"
import { bunWorkerClientLayers } from "../../../../src/infra/process/workers/bun-worker-rpc.js"
import * as ripgrep from "../../../../src/orchestration/agent-runtime/tools/files/ripgrep.js"
import { runRuntimeBackgroundWorker } from "../../../../src/orchestration/app-service/background/runtime-background-worker.js"
import { createProcessBackgroundClient } from "../../../../src/orchestration/app-service/background/worker-background-client.js"
import * as sessionArtifacts from "../../../../src/orchestration/session/persistence/storage/session-artifacts.js"
import { stringRequestId } from "../../../../src/protocol/rpc/rpc-request-id.js"
import { RuntimeBackgroundRpc } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { projectFolders, temporaryDirectories } from "../../../helpers/directories.js"
import { InThreadWorker } from "../../../helpers/in-thread-worker.js"
import { createRuntimeBackgroundOperations, createRuntimeBackgroundProjectMap } from "../../../../src/orchestration/app-service/background/runtime-background-projects.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { chatStore } from "./background/_chat-store-fixture.js"

const temporary = temporaryDirectories()

describe("runtime background Worker lifecycle", () => {
  test("isolates projects by their data folder, also two at one path, and can release and reopen one", async () => {
    const opens: string[] = []
    const closes: string[] = []
    const projects = createRuntimeBackgroundProjectMap(({ stateDir }) => {
      opens.push(stateDir)
      return { stateDir, close: async () => { closes.push(stateDir) } }
    })
    const a = projectFolders("/project/a")
    const b = projectFolders("/project/b")
    // Another repository took the folder of `a` while `a` is still open.
    const replacement = { projectRoot: a.projectRoot, stateDir: projectStateDir("/data/replacement") }

    const [openA, openB, openReplacement] = [projects.get(a), projects.get(b), projects.get(replacement)]
    expect([openA.stateDir, openB.stateDir, openReplacement.stateDir]).toEqual([a.stateDir, b.stateDir, replacement.stateDir])
    expect(projects.get(a)).toBe(openA)

    await projects.release(a.stateDir)
    expect(closes).toEqual([a.stateDir])
    expect(projects.get(b)).toBe(openB)
    expect(projects.get(replacement)).toBe(openReplacement)
    expect(projects.get(a)).not.toBe(openA)
    expect(opens).toEqual([a.stateDir, b.stateDir, replacement.stateDir, a.stateDir])

    await projects.dispose()
    await projects.dispose()
    expect(closes.toSorted()).toEqual([a.stateDir, a.stateDir, b.stateDir, replacement.stateDir].toSorted())
    expect(() => projects.get(projectFolders("/project/c"))).toThrow("shutting down")
  })

  test("Worker disposal joins a project release that waits for accepted reads and refuses new ones", async () => {
    const operations = createRuntimeBackgroundOperations("project")
    const closed: string[] = []
    const projects = createRuntimeBackgroundProjectMap(() => ({
      close() {
        closed.push("closing")
        return operations.close(() => { closed.push("cancelled") }, async () => { closed.push("disposed") })
      },
    }))
    projects.get(projectFolders("/project"))
    const read = Promise.withResolvers<string>()
    const accepted = operations.run(() => read.promise)
    const release = projects.release(projectStateDir("/project"))
    const disposal = projects.dispose().then(() => { closed.push("worker disposed") })
    await expect(operations.run(async () => "late")).rejects.toThrow("closing")
    expect(closed).toEqual(["closing", "cancelled"])
    read.resolve("settled")
    await expect(accepted).resolves.toBe("settled")
    await Promise.all([release, disposal])
    await projects.release(projectStateDir("/project"))
    expect(closed).toEqual(["closing", "cancelled", "disposed", "worker disposed"])
  })
})

/** Every new Worker runs the real Worker entry on this thread, until disposal. */
function backgroundWorkerOnThisThread(): Disposable {
  const originalWorker = globalThis.Worker
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class extends InThreadWorker {
    constructor() {
      super()
      void runRuntimeBackgroundWorker(this.self, { flywheel: "background.init", logHome: { stateDir: projectStateDir("/scratch/background-worker") }, logLevel: "ERROR", rebuildsSummaries: false })
    }
  } })
  return { [Symbol.dispose]() { Object.defineProperty(globalThis, "Worker", { configurable: true, value: originalWorker }) } }
}

/** The real Worker entry on this thread, and a client of its RPC group. */
function servedBackgroundWorker() {
  const installed = backgroundWorkerOnThisThread()
  const runtime = ManagedRuntime.make(RpcClient.layerProtocolWorker({ size: 1, concurrency: 8 }).pipe(Layer.provide(bunWorkerClientLayers(() => new Worker("worker.ts")))))
  type BackgroundRpcClient = RpcClient.RpcClient<RpcGroup.Rpcs<typeof RuntimeBackgroundRpc>, RpcClientError.RpcClientError>
  return {
    /** Resolves with "done", or with the message of the refusal or the failure. */
    call: <A, E>(run: (client: BackgroundRpcClient) => Effect.Effect<A, E>): Promise<string> =>
      runtime.runPromise(Effect.scoped(Effect.flatMap(RpcClient.make(RuntimeBackgroundRpc, { generateRequestId: stringRequestId }), run))).then(() => "done", errorMessage),
    async [Symbol.asyncDispose]() {
      await runtime.dispose()
      installed[Symbol.dispose]()
    },
  }
}

describe("the projects of a runtime background Worker", () => {
  test("two open projects at one path each list their own chats, and the close of one leaves the other", async () => {
    using _init = spyOn(Log, "init").mockResolvedValue(undefined)
    using _close = spyOn(Log, "closeGlobal").mockResolvedValue(undefined)
    using _policy = spyOn(crashPolicy, "installCrashPolicy").mockImplementation(() => {})
    using _worker = backgroundWorkerOnThisThread()
    const projectRoot = temporary("fw-one-path-")
    const placeWith = (chat: string) => {
      const place = temporary("fw-one-path-data-")
      chatStore(place).write((store) => { store.create(chat) })
      return { projectRoot, stateDir: projectStateDir(place) }
    }
    const owner = createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: projectStateDir("/scratch/background-worker") }, rebuildsSummaries: false })
    const earlier = owner.acquire(placeWith("earlier"))
    const replacement = owner.acquire(placeWith("replacement"))
    const chats = async (client: typeof earlier) => (await client.snapshot()).rows.map((row) => row.id)
    try {
      expect(await chats(earlier)).toEqual(["earlier"])
      expect(await chats(replacement)).toEqual(["replacement"])
      await earlier.close()
      expect(await chats(replacement)).toEqual(["replacement"])
    } finally {
      await earlier.close()
      await replacement.close()
      await owner.dispose()
    }
  })
})

describe("the jobs of a runtime background Worker", () => {
  test("a shutdown stops a running sweep, refuses a new job, and closes the log only after the sweep ended", async () => {
    const order: string[] = []
    using _init = spyOn(Log, "init").mockResolvedValue(undefined)
    using _close = spyOn(Log, "closeGlobal").mockImplementation(async () => { order.push("log closed") })
    using _policy = spyOn(crashPolicy, "installCrashPolicy").mockImplementation(() => {})
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const ended = Promise.withResolvers<void>()
    using sweeping = spyOn(sessionArtifacts, "sweepBreadcrumbs").mockImplementation(async (_stateDir, _now, options) => {
      started.resolve(options?.signal)
      await ended.promise
      order.push("sweep ended")
      return { trees: 1, removedTrees: 0, removedFiles: 0, keptEntries: 1, failures: 0, durationMs: 1 }
    })
    using load = spyOn(ripgrep, "loadRipgrepAddon").mockReturnValue(true)
    await using worker = servedBackgroundWorker()

    const stateDir = projectStateDir("/scratch/project")
    const sweep = worker.call((client) => client.RuntimeBackgroundSweepBreadcrumbs({ stateDir }))
    const signal = await started.promise
    const shutdown = worker.call((client) => client.RuntimeBackgroundShutdown())
    const late = await worker.call((client) => client.RuntimeBackgroundPrepareToolLibraries())

    expect(late).toContain("closing")
    expect(load).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
    expect(sweeping.mock.calls[0]?.[0]).toBe(stateDir)
    expect(order).toEqual([])
    ended.resolve()
    expect(await Promise.all([sweep, shutdown])).toEqual(["done", "done"])
    expect(order).toEqual(["sweep ended", "log closed"])
  })
})
