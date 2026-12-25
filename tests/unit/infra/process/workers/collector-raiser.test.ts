import { afterEach, describe, expect, test } from "bun:test"
import { dlopen, read, type Pointer } from "bun:ffi"

import type { DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { createRaisePass, startCollectorRaiser, type ProcessThreads } from "../../../../../src/infra/process/workers/collector-raiser.js"
import { terminateWorker, trackWorkerClose } from "../../../../../src/infra/process/workers/worker-termination.js"

const COLLECTOR = "JSC Heap Collector Thread"
const MARKING = "Heap Helper Thread"

/** Waits until `holds` answers true in `readings` readings in a row. */
async function waitFor(what: string, holds: () => boolean, readings = 1): Promise<void> {
  const deadline = performance.now() + 10_000
  for (let inARow = holds() ? 1 : 0; inARow < readings; inARow = holds() ? inARow + 1 : 0) {
    if (performance.now() > deadline) throw new Error(`waited too long until ${what}`)
    await Bun.sleep(10)
  }
}

/** The threads of a process that exists only here. Each raise and each end of
 *  a raise is written to `calls`, or throws while `refused` holds its text. */
function scriptedThreads(names: Map<number, string>) {
  const calls: string[] = []
  const refused = new Set<string>()
  const call = (text: string): void => {
    if (refused.has(text)) throw new Error(`refused: ${text}`)
    calls.push(text)
  }
  let held = 0
  const threads: ProcessThreads<string> = {
    list() {
      held += 1
      return new Set(names.keys())
    },
    release() { held -= 1 },
    name: (port) => names.get(port),
    raise(port) {
      call(`raise ${port}`)
      return `override ${port}`
    },
    endRaise(port, override) { call(`end ${override} of ${port}`) },
  }
  return { calls, refused, threads, heldLists: () => held }
}

describe("one pass over the threads", () => {
  test("raises each collector and marking thread once, and ends the raise of a thread that ended", () => {
    const names = new Map([[1, "Worker"], [2, COLLECTOR], [3, MARKING], [4, "JIT Worklist Helper Thread"], [5, ""]])
    const { calls, threads, heldLists } = scriptedThreads(names)
    const pass = createRaisePass(threads, (event) => { throw new Error(event.kind) })

    pass()
    pass()
    expect(calls).toEqual(["raise 2", "raise 3"])

    // The collector thread ended, and the next collection got a new one.
    names.delete(2)
    names.set(6, COLLECTOR)
    pass()
    pass()
    expect(calls).toEqual(["raise 2", "raise 3", "raise 6", "end override 2 of 2"])
    expect(heldLists()).toBe(0)
  })

  test("reports every failed step of every pass, and still raises the other threads", () => {
    const names = new Map([[1, COLLECTOR], [2, MARKING], [3, COLLECTOR]])
    const { calls, refused, threads, heldLists } = scriptedThreads(names)
    const events: unknown[] = []
    const pass = createRaisePass(threads, (event) => { events.push(event) })
    const eventsOfOnePass = () => {
      events.length = 0
      pass()
      return [...events]
    }
    const raiseFailed = { kind: "failed", error: "refused: raise 1" }
    refused.add("raise 1").add("end override 3 of 3")

    expect(eventsOfOnePass()).toEqual([raiseFailed])
    expect(calls).toEqual(["raise 2", "raise 3"])

    // A failure that lasts hides no other one, and each of its repeats is reported.
    names.delete(3)
    expect(eventsOfOnePass()).toEqual([raiseFailed, { kind: "failed", error: "refused: end override 3 of 3" }])
    expect(eventsOfOnePass()).toEqual([raiseFailed])

    refused.clear()
    expect(eventsOfOnePass()).toEqual([])
    expect(calls).toEqual(["raise 2", "raise 3", "raise 1"])
    expect(heldLists()).toBe(0)
  })

  test("reports once that no marking thread exists", () => {
    const names = new Map([[1, COLLECTOR], [2, "Renamed Helper Thread"]])
    const events: unknown[] = []
    const pass = createRaisePass(scriptedThreads(names).threads, (event) => { events.push(event) })

    for (let count = 0; count < 500; count += 1) pass()

    expect(events).toEqual([{ kind: "no-marking-threads" }])
  })
})

/** The Worker that the raiser starts, without a thread. */
class SilentWorker extends EventTarget {
  static readonly started: SilentWorker[] = []
  constructor() {
    super()
    SilentWorker.started.push(this)
  }
  report(data: { readonly kind: string; readonly error?: string }): void { this.dispatchEvent(new MessageEvent("message", { data })) }
  terminate(): void { this.dispatchEvent(new Event("close")) }
}

describe("the raiser's start", () => {
  const originalWorker = globalThis.Worker
  afterEach(() => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: originalWorker })
    SilentWorker.started.length = 0
  })

  test.each(["linux", "win32"] as const)("does nothing on %s", (platform) => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: SilentWorker })
    expect(startCollectorRaiser(platform)).toBeUndefined()
    expect(SilentWorker.started).toEqual([])
  })

  test("records each condition that its Worker reports in one warning", async () => {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: SilentWorker })
    const records: DebugLogRecordInput[] = []
    await Log.init({ forward: (record) => { records.push(record) } })
    try {
      const raiser = startCollectorRaiser("darwin")
      const [worker] = SilentWorker.started
      worker?.report({ kind: "failed", error: "task_threads answered 5" })
      worker?.report({ kind: "failed", error: "task_threads answered 5" })
      worker?.report({ kind: "no-marking-threads" })
      expect(records).toEqual([
        { type: "log.warn", payload: { service: "collector-raiser", message: "a garbage collector thread could not be scheduled with the event loops", error: "task_threads answered 5" } },
        { type: "log.warn", payload: { service: "collector-raiser", message: "no marking thread was found after a garbage collection, so an event loop can wait for one behind tool commands" } },
      ])

      worker?.report({ kind: "ended", error: "no such symbol" })
      worker?.dispatchEvent(new ErrorEvent("error", { message: "the reason between lines of the Worker's source" }))
      await raiser?.dispose()
      expect(records.slice(2)).toEqual([
        { type: "log.warn", payload: { service: "collector-raiser", message: "the thread that schedules garbage collector threads with the event loops ended", error: "no such symbol" } },
        { type: "log.warn", payload: { service: "collector-raiser", message: "the thread that schedules garbage collector threads with the event loops ended" } },
        { type: "log.warn", payload: { service: "collector-raiser", message: "garbage collector threads kept failing to be scheduled with the event loops", error: "task_threads answered 5", count: 1, windowMs: expect.any(Number) } },
      ])
    } finally {
      await Log.closeGlobal()
    }
  })
})

/** One thread as the kernel accounts for it. `raised` says that the thread put
 *  itself in the loops' class, or that a raise by another thread lasts.
 *
 *  The priority alone cannot say it: a machine can cap the priority of a whole
 *  process, as the macOS runners of GitHub do, and every thread then has the
 *  same one. A pass of a raiser also holds each thread for a moment, which
 *  reads as a raise, so only `LASTING` readings in a row prove one. */
interface ThreadReading {
  readonly port: number
  readonly name: string
  readonly priority: number
  readonly raised: boolean
}

/** Readings in a row, 10 ms apart, that outlast the pass of a raiser. */
const LASTING = 5

/** Reads the kernel's own account of this process's threads. */
function openThreadReader() {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    task_self_trap: { args: [], returns: "u32" },
    task_threads: { args: ["u32", "ptr", "ptr"], returns: "i32" },
    thread_info: { args: ["u32", "u32", "ptr", "ptr"], returns: "i32" },
    mach_port_deallocate: { args: ["u32", "u32"], returns: "i32" },
    mach_port_type: { args: ["u32", "u32", "ptr"], returns: "i32" },
    mach_port_get_refs: { args: ["u32", "u32", "u32", "ptr"], returns: "i32" },
    thread_policy_get: { args: ["u32", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    vm_deallocate: { args: ["u32", "u64", "u64"], returns: "i32" },
  })
  const task = symbols.task_self_trap()
  const list = new BigUint64Array(1)
  const count = new Uint32Array(1)
  const info = Buffer.alloc(112)
  // `THREAD_QOS_POLICY`, and the kernel's number for the loops' class in it.
  const classPolicy = 9
  const loopClass = 5
  const ownClass = new Int32Array(2)
  const rights = new Uint32Array(1)
  return {
    threads(): ThreadReading[] {
      expect(symbols.task_threads(task, list, count)).toBe(0)
      const address = list[0]!
      // SAFETY: the kernel mapped this many port names at this address for this call.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: an address that the kernel wrote
      const names = Number(address) as Pointer
      const ports = Array.from({ length: count[0]! }, (_, index) => read.u32(names, index * 4))
      symbols.vm_deallocate(task, address, BigInt(ports.length * 4))
      return ports.flatMap((port) => {
        const live = symbols.thread_info(port, 5, info, new Uint32Array([28])) === 0
        symbols.thread_policy_get(port, classPolicy, ownClass, new Uint32Array([2]), new Int32Array(1))
        symbols.mach_port_deallocate(task, port)
        // The thread itself has one right to its port, and a raise holds another.
        symbols.mach_port_get_refs(task, port, 0, rights)
        return live ? [{ port, name: info.toString("utf8", 48).split("\0", 1)[0]!, priority: info.readInt32LE(40), raised: ownClass[0] === loopClass || rights[0]! > 1 }] : []
      })
    },
    /** Whether this process still holds the name of a thread's port. */
    holdsPort: (port: number) => symbols.mach_port_type(task, port, new Uint32Array(1)) === 0,
  }
}

/** A thread that names itself and then only waits, with its port. A real
 *  collector thread appears after ten quiet seconds, which a unit test does
 *  not wait for. Its port finds the thread, because this process can have a
 *  real thread of the same name by then. */
async function namedThread(name: string, start = ""): Promise<{ readonly worker: Worker; readonly port: number }> {
  const worker = trackWorkerClose(new Worker(`data:text/javascript,${encodeURIComponent(`
    import { dlopen } from "bun:ffi"
    ${start}
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      pthread_setname_np: { args: ["ptr"], returns: "i32" },
      pthread_self: { args: [], returns: "ptr" },
      pthread_mach_thread_np: { args: ["ptr"], returns: "u32" },
    })
    symbols.pthread_setname_np(Buffer.from(${JSON.stringify(`${name}\0`)}))
    addEventListener("message", () => {})
    postMessage(symbols.pthread_mach_thread_np(symbols.pthread_self()))
  `)}`))
  const port = await new Promise<number>((resolve, reject) => {
    worker.addEventListener("message", (event) => { resolve(event.data) }, { once: true })
    worker.addEventListener("error", (event) => { reject(new Error(event.message)) }, { once: true })
  })
  return { worker, port }
}

/** Ends a raised thread while the raiser still passes, and waits until the
 *  raiser gave back its port name. */
async function endRaisedThread({ holdsPort }: ReturnType<typeof openThreadReader>, { worker, port }: Awaited<ReturnType<typeof namedThread>>): Promise<void> {
  await terminateWorker(worker)
  await waitFor("its port name is gone", () => !holdsPort(port))
}

const LOOP = "a loop ahead of tool commands"
const RAISE_LOOP = `
  import { prioritizeEventLoop } from ${JSON.stringify(new URL("../../../../../src/infra/process/container/event-loop-priority.ts", import.meta.url).href)}
  prioritizeEventLoop()
`

describe.skipIf(process.platform !== "darwin")("the raiser on this process's own threads", () => {
  test("schedules every collector and marking thread with the loops, and no other thread but its own", async () => {
    const reader = openThreadReader()
    const { threads } = reader
    await using cleanup = new AsyncDisposableStack()
    const start = async (name: string, code?: string) => {
      const thread = await namedThread(name, code)
      cleanup.defer(() => terminateWorker(thread.worker))
      return thread
    }
    const loop = await start(LOOP, RAISE_LOOP)
    const collector = await start(COLLECTOR)
    await start("an ordinary thread")
    const before = new Map(threads().map((thread) => [thread.port, thread]))
    const loopPriority = before.get(loop.port)?.priority
    expect([before.get(loop.port)?.raised, before.get(collector.port)?.raised]).toEqual([true, false])

    // The runtime's own threads that it raises stay raised for the rest of this process.
    const raiser = startCollectorRaiser()
    cleanup.defer(() => raiser?.dispose())
    cleanup.defer(() => endRaisedThread(reader, collector))
    const collecting = () => threads().filter((thread) => thread.name === COLLECTOR || thread.name === MARKING)
    await waitFor("every collector and marking thread is raised", () => collecting().some((thread) => thread.name === MARKING) && collecting().every((thread) => thread.raised && thread.priority === loopPriority), LASTING)

    // The raiser's thread is the only one that is new, raised, and no part of a collection.
    await waitFor("no other thread but the raiser's own is raised", () => {
      const others = threads().filter(({ port, name, raised }) => raised && name !== COLLECTOR && name !== MARKING && !before.get(port)?.raised)
      return others.length === 1 && !before.has(others[0]!.port)
    })
  }, 15_000)

  test("schedules each later collector thread, and keeps no port name of one that ended", async () => {
    const reader = openThreadReader()
    await using cleanup = new AsyncDisposableStack()
    const reading = (port: number) => reader.threads().find((thread) => thread.port === port)
    const loop = await namedThread(LOOP, RAISE_LOOP)
    cleanup.defer(() => terminateWorker(loop.worker))
    const loopPriority = reading(loop.port)?.priority
    const raiser = startCollectorRaiser()
    cleanup.defer(() => raiser?.dispose())
    for (let generation = 0; generation < 3; generation += 1) {
      const collector = await namedThread(COLLECTOR)
      await waitFor("the collector thread is raised", () => {
        const thread = reading(collector.port)
        return thread?.raised === true && thread.priority === loopPriority
      }, LASTING)
      await endRaisedThread(reader, collector)
    }
  }, 15_000)

  test("records only the reason when its thread cannot use the system's library", async () => {
    const OriginalWorker = globalThis.Worker
    const records: DebugLogRecordInput[] = []
    await using cleanup = new AsyncDisposableStack()
    cleanup.defer(() => Log.closeGlobal())
    await Log.init({ forward: (record) => { records.push(record) } })
    cleanup.defer(() => { Object.defineProperty(globalThis, "Worker", { configurable: true, value: OriginalWorker }) })
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: class extends OriginalWorker {
      constructor(url: string, options?: WorkerOptions) { super(url.replace("libSystem.B.dylib", "no-such-library.dylib"), options) }
    } })

    const raiser = startCollectorRaiser()
    cleanup.defer(() => raiser?.dispose())
    await waitFor("the end is recorded", () => records.length > 0)

    expect(records).toEqual([{ type: "log.warn", payload: { service: "collector-raiser", message: "the thread that schedules garbage collector threads with the event loops ended", error: expect.stringContaining("no-such-library.dylib") } }])
    expect(JSON.stringify(records)).not.toContain("data:text/javascript")
  }, 15_000)
})
