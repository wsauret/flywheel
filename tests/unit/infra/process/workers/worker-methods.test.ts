import { afterEach, expect, test } from "bun:test"
import { createBoundedWorkerSpawner, WORKER_GENERATION_BUDGETS } from "../../../../../src/infra/process/workers/bounded-worker-spawner.js"
import { hostedHere, hostedOnWorker, type HostedMethods } from "../../../../../src/infra/process/workers/worker-methods.js"
import { openTestObject, type TestObject, type TestObjectInit } from "../../../../helpers/methods-worker.js"

// A Worker message resumes most awaits here, and Bun 1.4.4 never settles an
// `expect(promise).resolves` that such a resumed caller makes. So each test
// awaits a value first and asserts on it after.

const hosts: HostedMethods<TestObject>[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

function onWorker(init: TestObjectInit = {}) {
  const spawn = createBoundedWorkerSpawner("projection-fold-cache")
  const workers: { ended: boolean }[] = []
  const host = hostedOnWorker<TestObject>({
    name: "test",
    specifier: new URL("../../../../helpers/methods-worker.ts", import.meta.url).href,
    init,
    spawn: (...args) => {
      const worker = spawn(...args)
      const seen = { ended: false }
      worker.addEventListener("close", () => { seen.ended = true })
      workers.push(seen)
      return worker
    },
  })
  hosts.push(host)
  return { host, workers }
}

/** The message that `call` rejects with, or its value. */
const outcome = <V>(call: Promise<V>): Promise<V | string> => call.catch((error: Error) => error.message)

test("calls run in the order they were made, and a call that throws fails alone with its reason", async () => {
  const { host, workers } = onWorker()
  const calls: Promise<string[] | void>[] = [host.call("add", "a"), host.call("refuse"), host.call("add", "b"), host.call("add", "c")]
  expect(await Promise.all(calls.map((call) => outcome(call)))).toEqual([["a"], "refused call", ["a", "b"], ["a", "b", "c"]])
  expect(workers).toHaveLength(1)
})

test("a Worker that ends or crashes fails each call it holds, and the next call starts another one until the budget is spent", async () => {
  const { host, workers } = onWorker()
  const ended = "the test Worker ended before it answered"
  for (let generation = 1; generation <= WORKER_GENERATION_BUDGETS["projection-fold-cache"]; generation += 1) {
    // A new Worker opens the object again, so it holds no earlier value.
    expect(await host.call("add", "a")).toEqual(["a"])
    if (generation % 2 === 1) {
      expect(await Promise.all([outcome(host.call("exit")), outcome(host.call("add", "held"))])).toEqual([ended, ended])
    } else {
      expect(await outcome(host.call("crash"))).toBeUndefined()
      expect(await outcome(host.call("add", "held"))).toContain("crashed")
    }
    expect(workers).toHaveLength(generation)
  }
  expect(await outcome(host.call("add", "a"))).toContain("exhausted its 3-generation Worker budget")
  expect(workers).toHaveLength(3)
})

test("a refused open fails its call, and the next call opens again on the same Worker", async () => {
  const { host, workers } = onWorker({ refusedOpens: 1 })
  expect(await outcome(host.call("add", "a"))).toBe("refused open 1")
  expect(await host.call("opens")).toBe(2)
  expect(workers).toHaveLength(1)
})

test("close answers the calls already made, ends the Worker, and refuses later calls", async () => {
  const { host, workers } = onWorker()
  const made = host.call("add", "a")
  await host.close()
  expect(workers).toEqual([{ ended: true }])
  expect(await made).toEqual(["a"])
  expect(await outcome(host.call("add", "b"))).toBe("the test Worker is closed")
  expect(workers).toHaveLength(1)
})

test("close never rejects: not for an object that refuses to close, an ended Worker, or a host that was never called", async () => {
  const refusing = onWorker({ closeFails: true })
  await refusing.host.call("opens")
  const ending = onWorker()
  const exited = outcome(ending.host.call("exit"))
  const unused = onWorker()
  const here = hostedHere(openTestObject({ closeFails: true }))
  for (const host of [refusing.host, ending.host, unused.host, here]) {
    expect(await outcome(host.close())).toBeUndefined()
    expect(await outcome(host.close())).toBeUndefined()
  }
  await exited
  expect([refusing.workers, ending.workers, unused.workers]).toEqual([[{ ended: true }], [{ ended: true }], []])
  expect(await outcome(here.call("add", "late"))).toContain("closed")
})
