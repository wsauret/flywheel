import type * as ffi from "bun:ffi"

import { Log } from "../../diagnostics/log.js"
import { coalesceRepeats } from "../../diagnostics/repeat-coalescer.js"
import { USER_INITIATED } from "../container/event-loop-priority.js"
import { createBoundedWorkerSpawner } from "./bounded-worker-spawner.js"
import { terminateWorker } from "./worker-termination.js"

/** Time between two passes. A collector thread that appears waits at most
 *  this long for its raise. Passes 10 ms apart left no fewer stalls. */
const PASS_INTERVAL_MS = 100

/** How long a condition's repeats are counted before one record states them. */
const REPEAT_WINDOW_MS = 60_000

/** What the raiser's thread reports to the thread that started it: one step
 *  that failed, that no marking thread exists, or why the thread ends. */
type RaiserEvent = { readonly kind: "failed" | "ended"; readonly error: string } | { readonly kind: "no-marking-threads" }

/** The threads of this process, each named by its Mach port. A call that the
 *  system refuses throws. */
export interface ProcessThreads<Override> {
  /** The live threads. The caller holds a right to each port until `release`. */
  list(): ReadonlySet<number>
  release(ports: ReadonlySet<number>): void
  /** The thread's name, or undefined when it ended after the list was read. */
  name(port: number): string | undefined
  /** Schedules a thread with the event loops until `endRaise`. Its port name
   *  stays this process's own until then, also when the thread ends. */
  raise(port: number): Override
  /** Ends the raise of a thread that ended, and frees its port name. */
  endRaise(port: number, override: Override): void
}

/** One pass: raises each garbage collector thread that is not raised yet, and
 *  ends the raise of each one that ended. The runtime's threads are found by
 *  name. The marking threads serve every heap of the process and stay; a
 *  heap's collector thread ends after ten seconds without work, so its next
 *  collection has a new one.
 *
 *  A thread that cannot be raised keeps no other from its raise. Every failed
 *  step is sent, and the receiver counts the repeats: a step that keeps
 *  failing sends one small message for each pass, ten a second. A process
 *  whose marking threads never appear, such as after a runtime update that
 *  renamed them, sends that once.
 *
 *  The raiser's Worker runs this function's text, so it closes over nothing
 *  outside itself. */
export function createRaisePass<Override>(threads: ProcessThreads<Override>, send: (event: RaiserEvent) => void): () => void {
  const collectorName = "JSC Heap Collector Thread"
  const markingName = "Heap Helper Thread"
  // The raiser's own first collection creates the marking threads, and a
  // thread that waits for a processor has not named itself yet.
  const passesToFindMarking = 100
  const raised = new Map<number, Override>()
  let passes = 0
  let markingFound = false
  const attempt = (step: () => void): void => {
    try {
      step()
    } catch (error) {
      send({ kind: "failed", error: error instanceof Error ? error.message : String(error) })
    }
  }
  return () => {
    attempt(() => {
      const ports = threads.list()
      for (const port of ports) {
        if (raised.has(port)) continue
        const name = threads.name(port)
        if (name === markingName) markingFound = true
        if (name === markingName || name === collectorName) attempt(() => { raised.set(port, threads.raise(port)) })
      }
      for (const [port, override] of raised) {
        if (ports.has(port)) continue
        raised.delete(port)
        attempt(() => { threads.endRaise(port, override) })
      }
      threads.release(ports)
    })
    passes += 1
    if (passes === passesToFindMarking && !markingFound) send({ kind: "no-marking-threads" })
  }
}

/** This process's threads through macOS's own library, after raising the
 *  calling thread. The raiser's Worker runs its text, so it closes over
 *  nothing outside itself. */
function openOwnThreads({ dlopen, read }: Pick<typeof ffi, "dlopen" | "read">, loopClass: number): ProcessThreads<ffi.Pointer | bigint> {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    pthread_set_qos_class_self_np: { args: ["u32", "i32"], returns: "i32" },
    task_self_trap: { args: [], returns: "u32" },
    task_threads: { args: ["u32", "ptr", "ptr"], returns: "i32" },
    thread_info: { args: ["u32", "u32", "ptr", "ptr"], returns: "i32" },
    vm_deallocate: { args: ["u32", "u64", "u64"], returns: "i32" },
    mach_port_deallocate: { args: ["u32", "u32"], returns: "i32" },
    pthread_from_mach_thread_np: { args: ["u32"], returns: "ptr" },
    pthread_override_qos_class_start_np: { args: ["ptr", "u32", "i32"], returns: "ptr" },
    pthread_override_qos_class_end_np: { args: ["ptr"], returns: "i32" },
  })
  const succeed = (call: string, code: number): void => { if (code !== 0) throw new Error(`${call} answered ${code}`) }
  succeed("pthread_set_qos_class_self_np", symbols.pthread_set_qos_class_self_np(loopClass, 0))

  const task = symbols.task_self_trap()
  const list = new BigUint64Array(1)
  const count = new Uint32Array(1)
  // `THREAD_EXTENDED_INFO`: 28 words, with the thread's name from byte 48.
  const extendedInfo = 5
  const info = Buffer.alloc(112)
  const words = new Uint32Array(1)
  // The end of a raise answers `EINVAL` for a thread that ended. Its handle is
  // freed, and the right that it held stays as a dead port name.
  const threadEnded = 22
  return {
    list() {
      succeed("task_threads", symbols.task_threads(task, list, count))
      const [address = 0n] = list
      const [length = 0] = count
      // SAFETY: the kernel mapped `length` port names at this address for this call, and nothing else frees them.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: an address that the kernel wrote
      const names = Number(address) as ffi.Pointer
      const ports = new Set<number>()
      for (let index = 0; index < length; index += 1) ports.add(read.u32(names, index * 4))
      symbols.vm_deallocate(task, address, BigInt(length * 4))
      return ports
    },
    release(ports) {
      for (const port of ports) symbols.mach_port_deallocate(task, port)
    },
    name(port) {
      words[0] = info.length / 4
      if (symbols.thread_info(port, extendedInfo, info, words) !== 0) return undefined
      return info.toString("utf8", 48, info.indexOf(0, 48))
    },
    raise(port) {
      const thread = symbols.pthread_from_mach_thread_np(port)
      const override = thread === null ? null : symbols.pthread_override_qos_class_start_np(thread, loopClass, 0)
      if (override === null) throw new Error("pthread_override_qos_class_start_np gave no override")
      return override
    },
    endRaise(port, override) {
      const code = symbols.pthread_override_qos_class_end_np(override)
      if (code === threadEnded) succeed("mach_port_deallocate", symbols.mach_port_deallocate(task, port))
      else succeed("pthread_override_qos_class_end_np", code)
    },
  }
}

export interface CollectorRaiser {
  /** Ends the raiser's thread. The threads that it raised stay raised. */
  dispose(): Promise<void>
}

/** Keeps this process's garbage collector threads scheduled with its event
 *  loops, ahead of tool commands (ARCH-RUNTIME-095).
 *
 *  An event loop that waits for work lets the runtime collect its heap on
 *  other threads, and it runs again only when they are done. The runtime
 *  leaves those threads at the default priority, where tool commands on a
 *  saturated machine held such a loop for up to 2.5 seconds.
 *
 *  A small raised Worker makes the passes, because the loop is the thread
 *  that stands still. Only macOS needs it: on Linux every thread of the
 *  process has the loop's priority, and on Windows the priority class covers
 *  the whole process, so the start does nothing there. A raise that fails is
 *  recorded and never stops the process. */
export function startCollectorRaiser(platform: NodeJS.Platform = process.platform): CollectorRaiser | undefined {
  if (platform !== "darwin") return undefined
  const log = Log.create({ service: "collector-raiser" })
  const failures = coalesceRepeats<string>({
    windowMs: REPEAT_WINDOW_MS,
    first: (error) => { log.warn("a garbage collector thread could not be scheduled with the event loops", { error }) },
    repeated: (error, { count, windowMs }) => { log.warn("garbage collector threads kept failing to be scheduled with the event loops", { error, count, windowMs }) },
  })
  const recordEnd = (evidence?: { readonly error: string }): void => { log.warn("the thread that schedules garbage collector threads with the event loops ended", evidence) }
  // The thread blocks between passes and never returns to its event loop. An
  // idle event loop hands its heap to a collector thread, and would then wait
  // for a thread that only this one raises. It blocks on a cell that nothing
  // writes, because a termination interrupts that wait and not a sleep.
  const source = `
    import { dlopen, read } from "bun:ffi"
    try {
      const pass = (${createRaisePass.toString()})((${openOwnThreads.toString()})({ dlopen, read }, ${USER_INITIATED}), (event) => postMessage(event))
      Bun.gc(true)
      const never = new Int32Array(new SharedArrayBuffer(4))
      for (;;) {
        pass()
        Atomics.wait(never, 0, 0, ${PASS_INTERVAL_MS})
      }
    } catch (error) {
      postMessage({ kind: "ended", error: error.message })
    }`
  // A data URL, as the log writer's Worker has, so the raiser needs no entry
  // of its own in a compiled build.
  const worker = createBoundedWorkerSpawner("collector-raiser")(`data:text/javascript,${encodeURIComponent(source)}`, { name: "flywheel-collector-raiser", ref: false, smol: true })
  worker.addEventListener("message", ({ data }: MessageEvent<RaiserEvent>) => {
    if (data.kind === "failed") failures.observe(data.error, data.error)
    else if (data.kind === "ended") recordEnd({ error: data.error })
    else log.warn("no marking thread was found after a garbage collection, so an event loop can wait for one behind tool commands")
  })
  // The text of an uncaught error quotes the thread's source, which no record
  // holds (ARCH-RUNTIME-075).
  worker.addEventListener("error", () => { recordEnd() })
  return {
    async dispose() {
      await terminateWorker(worker)
      failures.end()
    },
  }
}
