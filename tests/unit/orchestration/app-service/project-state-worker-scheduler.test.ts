import { describe, expect, jest, test, spyOn } from "bun:test"
import { DebugLog, type DebugLogRecord } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import type { ProjectStateOperation } from "../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { createProjectStateScheduler, runProjectStatePort, serveProjectStatePort } from "../../../../src/orchestration/app-service/project-state/worker/project-state-port.js"
import { decodeProjectStateResponse, encodeProjectStateRequest, type ProjectStateLane, type ProjectStateRequest, type ProjectStateResult } from "../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { InThreadWorker } from "../../../helpers/in-thread-worker.js"
import { enqueue, served } from "./_project-state-worker-fixture.js"

const temporary = temporaryDirectories()

describe("project state scheduler queueing", () => {
  test("finishes each item before switching lanes and alternates while both have work", async () => {
    const order: string[] = []
    const gate = Promise.withResolvers<void>()
    const scheduler = createProjectStateScheduler(async (operation) => {
      order.push(operation.kind)
      if (order.length === 1) {
        await gate.promise
        order.push("first finished")
      }
      return { result: { kind: "ok" } }
    })
    const read = () => enqueue(scheduler, "control", { kind: "position.capture" })
    const append = () => enqueue(scheduler, "execution", { kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId: "s", events: [] } } })
    const first = append()
    const second = enqueue(scheduler, "execution", { kind: "generation.close", projectId: "p", generation: 1 })
    const pending = [first, second, append(), read(), read(), read(), read()]
    gate.resolve()
    await Promise.all(pending)
    expect(order).toEqual([
      "execution.operation", "first finished", "position.capture", "generation.close",
      "position.capture", "execution.operation", "position.capture", "position.capture",
    ])
    await scheduler.close()
  })

  test("serves requests without a timer, alone or behind a backlog", async () => {
    // A zero timer costs about one millisecond in Bun, so a timer per queued
    // request capped the worker near a thousand requests per second while idle.
    const timers = spyOn(globalThis, "setTimeout")
    const kinds: string[] = []
    const scheduler = createProjectStateScheduler(async (operation) => { kinds.push(operation.kind); return { result: { kind: "ok" } } })
    try {
      await enqueue(scheduler, "control", { kind: "position.capture" })
      const second = enqueue(scheduler, "control", { kind: "position.capture" })
      // An idle scheduler starts the request in the same task.
      expect(kinds).toEqual(["position.capture", "position.capture"])
      await second
      await Promise.all(Array.from({ length: 100 }, () => enqueue(scheduler, "execution", { kind: "generation.admit", projectId: "p", generation: 1 })))
      expect(kinds).toHaveLength(102)
      expect(timers).toHaveBeenCalledTimes(0)
    } finally {
      timers.mockRestore()
      await scheduler.close()
    }
  })

  test("bounds each lane before insertion, and a refusal for pressure carries no head", async () => {
    const scheduler = createProjectStateScheduler(async () => ({ result: { kind: "ok" }, head: 1 }), { maxQueuedItems: 0 })
    await expect(served(scheduler, "execution", { kind: "generation.admit", projectId: "p", generation: 1 }))
      .resolves.toStrictEqual({ result: { kind: "refused", reason: "pressure" } })
  })

  test("yields to incoming control messages while execution remains queued", async () => {
    const order: string[] = []
    const scheduler = createProjectStateScheduler(async (operation) => {
      order.push(operation.kind)
      return { result: { kind: "ok" } }
    })
    // A port message is a task that arrives while the backlog drains.
    const control = new Promise<ProjectStateResult>((resolve) => {
      setImmediate(() => resolve(enqueue(scheduler, "control", { kind: "position.capture" })))
    })
    const execution = Array.from({ length: 8 }, () =>
      enqueue(scheduler, "execution", { kind: "generation.admit", projectId: "p", generation: 1 }))
    await Promise.all([...execution, control])
    expect(order.slice(0, 3)).toEqual(["generation.admit", "position.capture", "generation.admit"])
    await scheduler.close()
  })

  test("counts in-flight work, isolates lane bounds, joins work, and contains operation failure", async () => {
    const release = Promise.withResolvers<void>()
    const failure = new Error("operation failed")
    const scheduler = createProjectStateScheduler(async (operation) => {
      if (operation.kind === "generation.admit") {
        await release.promise
        throw failure
      }
      return { result: { kind: "ok" } }
    }, { maxQueuedItems: 1 })
    const execution = enqueue(scheduler, "execution", { kind: "generation.admit", projectId: "p", generation: 1 })
    await expect(enqueue(scheduler, "execution", { kind: "generation.close", projectId: "p", generation: 1 })).resolves.toMatchObject({ kind: "refused", reason: "pressure" })
    const control = enqueue(scheduler, "control", { kind: "position.capture" })
    let joined = false
    const close = scheduler.close().then(() => { joined = true })
    await Promise.resolve()
    expect(joined).toBe(false)
    await expect(enqueue(scheduler, "control", { kind: "position.capture" })).resolves.toMatchObject({ kind: "failed" })
    release.resolve()
    await expect(execution).resolves.toEqual({ kind: "failed", error: failure })
    await expect(control).resolves.toEqual({ kind: "ok" })
    await close
    expect(joined).toBe(true)
  })

  test("the request port queues each request on the lane it names in port order and refuses a request outside its lane", async () => {
    const scheduler = createProjectStateScheduler(async () => ({ result: { kind: "ok" } }))
    const admitted: string[] = []
    const channel = new MessageChannel()
    serveProjectStatePort(channel.port2, {
      enqueue(lane, operation, admission, onServed) {
        admitted.push(`${lane} ${operation.kind === "execution.operation" ? operation.operation.kind : operation.kind}`)
        return scheduler.enqueue(lane, operation, admission, onServed)
      },
    }, () => {})
    const answered = new Map<number, string>()
    const allAnswered = Promise.withResolvers<void>()
    channel.port1.addEventListener("message", (event) => {
      const response = decodeProjectStateResponse(event.data)
      if (response) answered.set(response.id, response.result.kind)
      if (answered.size === 7) allAnswered.resolve()
    })
    channel.port1.start()
    let id = 0
    const post = (request: Omit<ProjectStateRequest, "id">) => {
      const encoded = encodeProjectStateRequest({ id: ++id, ...request })
      channel.port1.postMessage(encoded, [encoded.buffer])
    }
    const capture = { lane: "control", operation: { kind: "position.capture" } } as const
    // An execution operation that names the control lane is refused unanswered.
    post({ lane: "control", operation: { kind: "generation.admit", projectId: "p", generation: 1 } })
    for (let index = 0; index < 3; index += 1) post(capture)
    post({ lane: "execution", operation: { kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId: "s", events: [] } } } })
    for (let index = 0; index < 3; index += 1) post(capture)
    await allAnswered.promise
    channel.port1.close()

    expect(admitted).toEqual([
      "control position.capture", "control position.capture", "control position.capture",
      "execution append",
      "control position.capture", "control position.capture", "control position.capture",
    ])
    expect(answered.has(1)).toBe(false)
    expect(answered.get(5)).toBe("ok")
    await scheduler.close()
  })
})

/** What the service of `recordedPort` answers to its next request. */
interface NextAnswer {
  readonly timing: { readonly queueWaitMs: number; readonly serviceMs: number }
  readonly result: ProjectStateResult
}

/** A request port whose service answers with the timing and result that each
 *  request of the test names. `written` holds the lines that reach the log at
 *  the default level, and `recorded` every record that the port made. */
async function recordedPort() {
  await using setup = new AsyncDisposableStack()
  const written: DebugLogRecord[] = []
  const stateDir = projectStateDir(temporary("state-port-records-"))
  setup.defer(() => DebugLog.close())
  setup.use(spyOn(Log, "init").mockImplementation(async () => {
    DebugLog.openDirectory({ stateDir, openSink: () => ({ write: (line) => { written.push(JSON.parse(line)) }, drain() {}, close() {} }) })
  }))
  // A record that comes after the close of the log is lost, as in the Worker.
  setup.use(spyOn(Log, "closeGlobal").mockImplementation(() => DebugLog.close()))
  const record = setup.use(spyOn(DebugLog, "record"))
  const worker = new InThreadWorker()
  const channel = new MessageChannel()
  setup.defer(() => { channel.port1.close() })
  let next: NextAnswer
  await runProjectStatePort(worker.self, { port: channel.port2, stateDir, role: "read" }, async () => ({
    enqueue(_lane, _operation, _admission, onServed) {
      onServed?.(next.timing)
      return Promise.resolve({ result: next.result })
    },
    close: async () => {},
  }))
  let answered = () => {}
  channel.port1.addEventListener("message", () => { answered() })
  channel.port1.start()
  const cleanup = setup.move()
  return {
    written,
    recorded: () => record.mock.calls.map(([input]) => input),
    async request(lane: ProjectStateLane, queueWaitMs: number, serviceMs: number, result: ProjectStateResult = { kind: "ok" }) {
      next = { timing: { queueWaitMs, serviceMs }, result }
      const answer = Promise.withResolvers<void>()
      answered = answer.resolve
      const operation: ProjectStateOperation = lane === "control" ? { kind: "position.capture" } : { kind: "generation.admit", projectId: "p", generation: 1 }
      const encoded = encodeProjectStateRequest({ id: 1, lane, operation })
      channel.port1.postMessage(encoded, [encoded.buffer])
      await answer.promise
    },
    async close() {
      const closed = Promise.withResolvers<void>()
      worker.addEventListener("message", () => { closed.resolve() }, { once: true })
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
      worker.postMessage({ flywheel: "state.close" })
      await closed.promise
    },
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}

describe("project state request records", () => {
  test("only a slow or failed request reaches the default level, and every request records its fields", async () => {
    await using port = await recordedPort()
    await port.request("control", 249.9, 249.9)
    await port.request("control", 0, 3, { kind: "refused", reason: "pressure" })
    expect(port.written).toEqual([])

    await port.request("control", 2, 250)
    await port.request("execution", 300, 1, { kind: "failed", error: new Error("disk I/O error") })
    const slow = { role: "read", operation: "position.capture", lane: "control", queueWaitMs: 2, serviceMs: 250, encodeMs: expect.any(Number), responseBytes: expect.any(Number), outcome: "ok" }
    const failed = { ...slow, operation: "generation.admit", lane: "execution", queueWaitMs: 300, serviceMs: 1, outcome: "failed" }
    expect(port.written.map(({ payload }) => payload)).toEqual([slow, failed])
    expect(port.recorded().map(({ payload }) => payload)).toEqual([
      { ...slow, queueWaitMs: 249.9, serviceMs: 249.9 },
      { ...slow, queueWaitMs: 0, serviceMs: 3, outcome: "refused" },
      slow,
      failed,
    ])

    // Neither one opened an episode of long waits.
    await port.close()
    expect(port.written).toHaveLength(2)
  })

  test("the long waits of one lane in a minute are one full record and one count with the longest wait", async () => {
    jest.useFakeTimers()
    try {
      await using port = await recordedPort()
      await port.request("control", 900, 1)
      await port.request("control", 700, 1)
      await port.request("execution", 400, 1)
      await port.request("control", 250, 1)
      expect(port.written).toMatchObject([
        { payload: { lane: "control", operation: "position.capture", queueWaitMs: 900 } },
        { payload: { lane: "execution", operation: "generation.admit", queueWaitMs: 400 } },
      ])
      // A counted wait keeps its own record below the default level.
      expect(port.recorded()).toHaveLength(4)
      jest.advanceTimersByTime(60_000)
      expect(port.written.slice(2).map(({ payload }) => payload)).toEqual([{ role: "read", lane: "control", count: 2, longestWaitMs: 700, windowMs: 60_000 }])

      // The next window counts its own waits only.
      await port.request("control", 300, 1)
      jest.advanceTimersByTime(60_000)
      expect(port.written.slice(3).map(({ payload }) => payload)).toEqual([{ role: "read", lane: "control", count: 1, longestWaitMs: 300, windowMs: 60_000 }])
    } finally {
      jest.useRealTimers()
    }
  })

  test("the close of the Worker reports each pending count of long waits and of repeated failures before the log closes", async () => {
    await using port = await recordedPort()
    // More waits than the coalescer keeps as a sample, with the longest last.
    for (let wait = 0; wait <= 300; wait += 1) await port.request("control", 300 + wait, 1)
    await port.request("execution", 500, 1)
    await port.request("execution", 400, 1)
    expect(port.written).toHaveLength(2)
    // One store fault fails every request that meets it: the first records in full.
    for (let failure = 0; failure < 3; failure += 1) await port.request("control", 1, 1, { kind: "failed", error: new Error("disk I/O error") })
    expect(port.written.slice(2)).toMatchObject([{ payload: { lane: "control", operation: "position.capture", outcome: "failed", serviceMs: 1 } }])
    await port.close()
    expect(port.written.slice(3).map(({ payload }) => payload)).toEqual([
      { role: "read", lane: "control", count: 300, longestWaitMs: 600, windowMs: expect.any(Number) },
      { role: "read", lane: "execution", count: 1, longestWaitMs: 400, windowMs: expect.any(Number) },
      { role: "read", lane: "control", operation: "position.capture", outcome: "failed", count: 2, windowMs: expect.any(Number) },
    ])
  })
})

describe("work while the scheduler is idle", () => {
  const capture = { kind: "position.capture" } as const
  const admit = { kind: "generation.admit", projectId: "p", generation: 1 } as const

  test("runs a step only while neither lane holds work, and every operation that waits runs before the next step", async () => {
    const order: string[] = []
    const scheduler = createProjectStateScheduler(async (operation) => { order.push(operation.kind); return { result: { kind: "ok" } } })
    const operations: Promise<unknown>[] = []
    let steps = 0
    const finished = scheduler.whileIdle(async () => {
      order.push(`step ${++steps}`)
      if (steps === 1) {
        // Two operations of each lane, and the Worker's own task, arrive while the first step runs.
        operations.push(enqueue(scheduler, "control", capture), enqueue(scheduler, "control", capture),
          enqueue(scheduler, "execution", admit), enqueue(scheduler, "execution", admit),
          scheduler.schedule("execution", async () => { order.push("own task") }))
      }
      return steps === 3
    })
    // The slot starts in a later task, so an answer that is due now goes out first.
    expect(order).toEqual([])
    expect(await finished).toBe(true)
    await Promise.all(operations)
    expect(order).toEqual([
      "step 1", "position.capture", "generation.admit", "position.capture", "generation.admit", "own task", "step 2", "step 3",
    ])
    await scheduler.close()
  })

  test.each([
    { ends: "with more steps left", outcome: async () => false, settles: "false" },
    { ends: "as the last step", outcome: async () => true, settles: "true" },
    { ends: "with a failure", outcome: async () => { throw new Error("damaged page") }, settles: "damaged page" },
  ])("a close joins a step that ends $ends, starts no other, and settles the work after that step", async ({ outcome, settles }) => {
    const order: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const scheduler = createProjectStateScheduler(async () => ({ result: { kind: "ok" } }))
    const settled = scheduler.whileIdle(async () => {
      order.push("step")
      entered.resolve()
      await release.promise
      order.push("step ended")
      return outcome()
    }).then(String, (error: Error) => error.message).then((result) => { order.push(result) })
    await entered.promise
    const closed = scheduler.close().then(() => { order.push("closed") })
    // A result that did not wait for the step settles in this turn.
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    release.resolve()
    await Promise.all([settled, closed])
    expect(order).toEqual(["step", "step ended", settles, "closed"])
  })

  test("a close settles work that waits for its next step at once, and refuses later work", async () => {
    const release = Promise.withResolvers<void>()
    const scheduler = createProjectStateScheduler(async () => { await release.promise; return { result: { kind: "ok" } } })
    let steps = 0
    const step = async () => { steps += 1; return true }
    const operation = enqueue(scheduler, "control", capture)
    const waiting = scheduler.whileIdle(step)
    const closed = scheduler.close()
    // The operation still runs, so only the close can settle the work.
    expect(await waiting).toBe(false)
    release.resolve()
    await Promise.all([operation, closed])
    expect(await scheduler.whileIdle(step)).toBe(false)
    expect(steps).toBe(0)
  })
})
