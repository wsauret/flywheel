import { expect, test } from "bun:test"
import { ProjectStateUnavailableError } from "../../../../../src/orchestration/app-service/project-state/project-state-client.js"
import { spawnProjectStateWorker } from "../../../../../src/orchestration/app-service/project-state/project-state-worker-spawner.js"
import { decodeProjectStateRequest, encodeProjectStateClosed } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { WorkerGenerationBudgetExhausted, WorkerRoleAlreadyLive } from "../../../../../src/infra/process/workers/bounded-worker-spawner.js"
import { startProjectStateStandby } from "../../../../../src/orchestration/app-service/project-state/project-state-standby.js"
import { ServeStartupFailure, startRefusalOf } from "../../../../../src/protocol/runtime/serve-handshake.js"
import { projectFolders } from "../../../../helpers/directories.js"

/** Installs a recording Worker constructor for one test; the caller restores
 *  it. Each Worker hands the port it would serve to `serve`, which closes it
 *  unless the test serves it. */
function recordingWorkers(serve = (port: MessagePort) => { port.close() }) {
  const original = globalThis.Worker
  const workers: RecordingWorker[] = []
  class RecordingWorker extends EventTarget {
    terminated = false
    shutdownError: Error | null = null
    readonly frames: string[] = []
    constructor() { super(); workers.push(this) }
    postMessage(message: { flywheel: string; executionCwd?: string; port?: MessagePort }) {
      this.frames.push(message.flywheel)
      if (message.flywheel === "state.init") {
        expect(message.executionCwd).toBe("/execution")
        if (message.port) serve(message.port)
      }
      if (message.flywheel === "state.close") this.dispatchEvent(new MessageEvent("message", { data: encodeProjectStateClosed(this.shutdownError) }))
    }
    terminate() {
      this.terminated = true
      this.dispatchEvent(new Event("close"))
    }
  }
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: RecordingWorker })
  return { workers, restore: () => Object.defineProperty(globalThis, "Worker", { configurable: true, value: original }) }
}

const PROJECT = { ...projectFolders("project"), userDataRoot: "user-data", accountHome: "account-home" }

test("a project acquisition retains its generation budget and replacement waits for joined termination", async () => {
  const { workers, restore } = recordingWorkers()
  try {
    const owner = spawnProjectStateWorker(PROJECT, "/execution", "worker.ts")
    for (let generation = 0; generation < 3; generation += 1) {
      const client = owner.acquire()
      expect(() => owner.acquire()).toThrow(WorkerRoleAlreadyLive)
      if (generation === 1) workers[generation]!.shutdownError = new Error("close failed")
      const worker = workers[generation]!
      // Termination is observed, not assumed: the join waits for the close below.
      worker.terminate = () => { worker.terminated = true }
      const closed = client.close()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(worker.terminated).toBe(true)
      expect(() => owner.acquire()).toThrow(WorkerRoleAlreadyLive)
      worker.dispatchEvent(new Event("close"))
      if (generation === 1) await expect(closed).rejects.toThrow("close failed")
      else await closed
    }
    expect(() => owner.acquire()).toThrow(WorkerGenerationBudgetExhausted)
    expect(workers).toHaveLength(3)
  } finally {
    restore()
  }
})

test("both lanes reach the state Worker on one port in the order the client sent them", async () => {
  const received: string[] = []
  const allReceived = Promise.withResolvers<void>()
  const { workers, restore } = recordingWorkers((port) => {
    port.addEventListener("message", (event) => {
      const request = decodeProjectStateRequest(event.data)
      const operation = request?.operation.kind === "execution.operation" ? request.operation.operation : request?.operation
      received.push(`${request?.lane} ${operation?.kind}`)
      if (received.length === 7) allReceived.resolve()
    })
    port.start()
  })
  try {
    const client = spawnProjectStateWorker(PROJECT, "/execution", "worker.ts").acquire()
    const pending: Promise<unknown>[] = []
    for (let index = 0; index < 3; index += 1) pending.push(client.control({ kind: "position.capture" }))
    pending.push(client.execution({ kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId: "s", events: [] } } }))
    for (let index = 0; index < 3; index += 1) pending.push(client.control({ kind: "position.capture" }))
    await allReceived.promise
    // The Worker ends without answering, which settles every pending request.
    workers[0]!.dispatchEvent(new Event("close"))
    await Promise.allSettled(pending)
    await client.close()

    expect(received).toEqual([
      "control position.capture", "control position.capture", "control position.capture",
      "execution append",
      "control position.capture", "control position.capture", "control position.capture",
    ])
  } finally {
    restore()
  }
})

test("a start the state Worker reports as failed reaches requests in its own words and keeps its refusal", async () => {
  const { workers, restore } = recordingWorkers()
  try {
    const client = spawnProjectStateWorker(PROJECT, "/execution", "worker.ts").acquire()
    const read = client.control({ kind: "position.capture" })
    const refusal = { kind: "state-from-newer-release", stateEpoch: 99, readableEpoch: 2 } as const
    const failure = new Error("project state workspace preparation failed", { cause: new ServeStartupFailure("a newer release wrote workspace state epoch 99", refusal) })
    workers[0]!.dispatchEvent(new MessageEvent("message", { data: structuredClone(encodeProjectStateClosed(failure)) }))

    const error = await read.then(() => undefined, (cause: unknown) => cause)
    expect(error).toBeInstanceOf(ProjectStateUnavailableError)
    expect(error).toMatchObject({ message: "project state is unavailable: project state workspace preparation failed: a newer release wrote workspace state epoch 99" })
    expect(startRefusalOf(error)).toEqual(refusal)
    expect(client.available).toBe(false)
    const late = await client.control({ kind: "position.capture" }).then(() => undefined, (cause: unknown) => cause)
    expect(startRefusalOf(late)).toEqual(refusal)
  } finally {
    restore()
  }
})

test("the first acquisition takes the pre-started Worker without spending the project's budget", async () => {
  const { workers, restore } = recordingWorkers()
  try {
    const standby = startProjectStateStandby("worker.ts")
    const owner = spawnProjectStateWorker(PROJECT, "/execution", "worker.ts", undefined, standby)
    const first = owner.acquire()
    expect(workers).toHaveLength(1)
    expect(workers[0]!.frames).toEqual(["state.preload", "state.init"])
    await standby.dispose()
    expect(workers[0]!.terminated).toBe(false)
    await first.close()
    for (let generation = 0; generation < 3; generation += 1) await owner.acquire().close()
    expect(() => owner.acquire()).toThrow(WorkerGenerationBudgetExhausted)
    expect(workers).toHaveLength(4)
    expect(workers.slice(1).map((worker) => worker.frames[0])).toEqual(["state.init", "state.init", "state.init"])
  } finally {
    restore()
  }
})

test("a pre-started Worker that failed leaves the first acquisition to spawn its own, and disposal joins it", async () => {
  const { workers, restore } = recordingWorkers()
  try {
    const standby = startProjectStateStandby("worker.ts")
    const failed = workers[0]!
    // Termination is observed, not assumed: the join waits for the close below.
    failed.terminate = () => { failed.terminated = true }
    failed.dispatchEvent(new ErrorEvent("error", { message: "import failed" }))
    expect(failed.terminated).toBe(true)
    let disposed = false
    const disposal = standby.dispose().then(() => { disposed = true })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(disposed).toBe(false)
    failed.dispatchEvent(new Event("close"))
    await disposal
    const owner = spawnProjectStateWorker(PROJECT, "/execution", "worker.ts", undefined, standby)
    const client = owner.acquire()
    expect(workers).toHaveLength(2)
    expect(workers[1]!.frames).toEqual(["state.init"])
    await client.close()
  } finally {
    restore()
  }
})

test("the service's disposal terminates an untaken pre-started Worker", async () => {
  const { workers, restore } = recordingWorkers()
  try {
    const untaken = startProjectStateStandby("worker.ts")
    await untaken.dispose()
    expect(workers[0]!.terminated).toBe(true)
    expect(untaken.take()).toBeUndefined()
  } finally {
    restore()
  }
})
