import { describe, expect, spyOn, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { errorMessage } from "../../../../src/infra/diagnostics/error-message.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import * as crashPolicy from "../../../../src/infra/process/crash-policy.js"
import { bunWorkerClientLayers } from "../../../../src/infra/process/workers/bun-worker-rpc.js"
import * as ripgrep from "../../../../src/orchestration/agent-runtime/tools/files/ripgrep.js"
import { runRuntimeBackgroundWorker } from "../../../../src/orchestration/app-service/background/runtime-background-worker.js"
import * as sessionArtifacts from "../../../../src/orchestration/session/persistence/storage/session-artifacts.js"
import { stringRequestId } from "../../../../src/protocol/rpc/rpc-request-id.js"
import { RuntimeBackgroundRpc } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { InThreadWorker } from "../../../helpers/in-thread-worker.js"
import { createRuntimeBackgroundOperations, createRuntimeBackgroundProjectMap } from "../../../../src/orchestration/app-service/background/runtime-background-projects.js"

describe("runtime background Worker lifecycle", () => {
  test("isolates sibling projects and can release and reopen one", async () => {
    const opens: string[] = []
    const closes: string[] = []
    const projects = createRuntimeBackgroundProjectMap((projectRoot) => {
      opens.push(projectRoot)
      return { projectRoot, close: async () => { closes.push(projectRoot) } }
    })

    const a = projects.get("/project/a")
    const b = projects.get("/project/b")
    expect(a.projectRoot).toBe("/project/a")
    expect(b.projectRoot).toBe("/project/b")
    expect(projects.get("/project/a")).toBe(a)

    await projects.release("/project/a")
    expect(closes).toEqual(["/project/a"])
    expect(projects.get("/project/b")).toBe(b)
    expect(projects.get("/project/a")).not.toBe(a)
    expect(opens).toEqual(["/project/a", "/project/b", "/project/a"])

    await projects.dispose()
    await projects.dispose()
    expect(closes).toEqual(["/project/a", "/project/b", "/project/a"])
    expect(() => projects.get("/project/c")).toThrow("shutting down")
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
    projects.get("/project")
    const read = Promise.withResolvers<string>()
    const accepted = operations.run(() => read.promise)
    const release = projects.release("/project")
    const disposal = projects.dispose().then(() => { closed.push("worker disposed") })
    await expect(operations.run(async () => "late")).rejects.toThrow("closing")
    expect(closed).toEqual(["closing", "cancelled"])
    read.resolve("settled")
    await expect(accepted).resolves.toBe("settled")
    await Promise.all([release, disposal])
    await projects.release("/project")
    expect(closed).toEqual(["closing", "cancelled", "disposed", "worker disposed"])
  })
})

/** The real Worker entry on this thread, and a client of its RPC group. */
function servedBackgroundWorker() {
  const originalWorker = globalThis.Worker
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class extends InThreadWorker {
    constructor() {
      super()
      void runRuntimeBackgroundWorker(this.self, { flywheel: "background.init", logBase: "/scratch/background-worker", logLevel: "ERROR", rebuildsSummaries: false })
    }
  } })
  const runtime = ManagedRuntime.make(RpcClient.layerProtocolWorker({ size: 1, concurrency: 8 }).pipe(Layer.provide(bunWorkerClientLayers(() => new Worker("worker.ts")))))
  type BackgroundRpcClient = RpcClient.RpcClient<RpcGroup.Rpcs<typeof RuntimeBackgroundRpc>, RpcClientError.RpcClientError>
  return {
    /** Resolves with "done", or with the message of the refusal or the failure. */
    call: <A, E>(run: (client: BackgroundRpcClient) => Effect.Effect<A, E>): Promise<string> =>
      runtime.runPromise(Effect.scoped(Effect.flatMap(RpcClient.make(RuntimeBackgroundRpc, { generateRequestId: stringRequestId }), run))).then(() => "done", errorMessage),
    async [Symbol.asyncDispose]() {
      await runtime.dispose()
      Object.defineProperty(globalThis, "Worker", { configurable: true, value: originalWorker })
    },
  }
}

describe("the jobs of a runtime background Worker", () => {
  test("a shutdown stops a running sweep, refuses a new job, and closes the log only after the sweep ended", async () => {
    const order: string[] = []
    using _init = spyOn(Log, "init").mockResolvedValue(undefined)
    using _close = spyOn(Log, "closeGlobal").mockImplementation(async () => { order.push("log closed") })
    using _policy = spyOn(crashPolicy, "installCrashPolicy").mockImplementation(() => {})
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const ended = Promise.withResolvers<void>()
    using _sweep = spyOn(sessionArtifacts, "sweepBreadcrumbs").mockImplementation(async (_projectRoot, _now, options) => {
      started.resolve(options?.signal)
      await ended.promise
      order.push("sweep ended")
      return { trees: 1, removedTrees: 0, removedFiles: 0, keptEntries: 1, failures: 0, durationMs: 1 }
    })
    using load = spyOn(ripgrep, "loadRipgrepAddon").mockReturnValue(true)
    await using worker = servedBackgroundWorker()

    const sweep = worker.call((client) => client.RuntimeBackgroundSweepBreadcrumbs({ projectRoot: "/scratch/project" }))
    const signal = await started.promise
    const shutdown = worker.call((client) => client.RuntimeBackgroundShutdown())
    const late = await worker.call((client) => client.RuntimeBackgroundPrepareToolLibraries())

    expect(late).toContain("closing")
    expect(load).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
    expect(order).toEqual([])
    ended.resolve()
    expect(await Promise.all([sweep, shutdown])).toEqual(["done", "done"])
    expect(order).toEqual(["sweep ended", "log closed"])
  })
})
