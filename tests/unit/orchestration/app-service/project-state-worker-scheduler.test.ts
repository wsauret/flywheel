import { describe, expect, test, spyOn } from "bun:test"
import { createProjectStateScheduler, serveProjectStatePort } from "../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import type { ProjectStateOperation } from "../../../../src/orchestration/app-service/project-state/project-state-operation.js"
import { decodeProjectStateResponse, encodeProjectStateRequest, type ProjectStateRequest, type ProjectStateResult } from "../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { enqueue, served } from "./_project-state-worker-fixture.js"

describe("project state scheduler queueing", () => {
  test("runs control after the complete current execution item", async () => {
    const order: string[] = []
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const scheduler = createProjectStateScheduler(async (operation: ProjectStateOperation) => {
      order.push(`start:${operation.kind}`)
      if (operation.kind === "execution.operation") await blocked
      order.push(`end:${operation.kind}`)
      return { result: { kind: "ok" } }
    })

    const first = enqueue(scheduler, "execution", {
      kind: "execution.operation",
      projectId: "p",
      generation: 1,
      operation: { kind: "append", item: { sessionId: "s", events: [], inFlight: [{ op: "put", kind: "tool", key: "k", payload: {} }] } },
    })
    await Promise.resolve()
    const second = enqueue(scheduler, "execution", { kind: "generation.close", projectId: "p", generation: 1 })
    const control = enqueue(scheduler, "control", { kind: "position.capture" })
    release()
    await Promise.all([first, second, control])

    expect(order).toEqual([
      "start:execution.operation",
      "end:execution.operation",
      "start:position.capture",
      "end:position.capture",
      "start:generation.close",
      "end:generation.close",
    ])
  })

  test("while both lanes hold work they take turns, so neither waits behind a backlog of the other", async () => {
    const order: string[] = []
    let gate = Promise.withResolvers<void>()
    const scheduler = createProjectStateScheduler(async (operation) => {
      const kind = operation.kind === "execution.operation" ? operation.operation.kind : operation.kind
      order.push(kind === "position.capture" ? "read" : kind === "append" ? "append" : "admit")
      if (order.length === 1) await gate.promise
      return { result: { kind: "ok" } }
    })
    const read = () => enqueue(scheduler, "control", { kind: "position.capture" })
    const append = () => enqueue(scheduler, "execution", { kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "append", item: { sessionId: "s", events: [] } } })
    const reads = Array.from({ length: 5 }, read)
    const committed = [append(), append(), append()]
    reads.push(read(), read())
    gate.resolve()
    await Promise.all([...reads, ...committed])
    expect(order).toEqual(["read", "append", "read", "append", "read", "append", "read", "read", "read", "read"])

    order.length = 0
    gate = Promise.withResolvers<void>()
    const admits = Array.from({ length: 5 }, () => enqueue(scheduler, "execution", { kind: "generation.admit", projectId: "p", generation: 1 }))
    const controls = [read(), read(), read()]
    gate.resolve()
    await Promise.all([...admits, ...controls])
    expect(order).toEqual(["admit", "read", "admit", "read", "admit", "read", "admit", "admit"])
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
    })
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
