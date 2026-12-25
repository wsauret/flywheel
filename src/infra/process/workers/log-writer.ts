import { LOG_FILE_SOURCE, type LogFileEvents, type LogFileTarget, type LogSink } from "../../diagnostics/log-file.js"
import { withDeadline } from "../../timing/with-deadline.js"
import { createBoundedWorkerSpawner } from "./bounded-worker-spawner.js"

/** Bytes of lines that wait for the writer thread. A burst of the size that a
 *  live service writes is a few kilobytes, so only a record storm, or a file
 *  system that stands still under one, reaches the bound. */
const QUEUE_BYTES = 4 * 1024 * 1024

/** How long an exit and a close wait for the writer thread. */
const WRITER_WAIT_MS = 1_000

/** The writer thread's messages: one line, the target that precedes every
 *  line, or the end of the log. */
type WriterRequest =
  | string
  | { readonly kind: "open"; readonly target: LogFileTarget; readonly queued: Int32Array }
  | { readonly kind: "close" }

type WriterEvent = { readonly kind: "opened" } | { readonly kind: "failed"; readonly message: string }

/** The writer thread's body, serialized into its source, so it closes over
 *  nothing outside itself. */
function logWriterThread(openLogFile: (target: LogFileTarget, events: LogFileEvents) => LogSink): void {
  let file: LogSink
  let queued: Int32Array
  const send = (event: WriterEvent): void => { postMessage(event) }
  addEventListener("message", (event: MessageEvent<WriterRequest>) => {
    const request = event.data
    if (typeof request === "string") {
      file.write(request)
      const bytes = Buffer.byteLength(request)
      if (Atomics.sub(queued, 0, bytes) === bytes) Atomics.notify(queued, 0)
    } else if (request.kind === "open") {
      queued = request.queued
      file = openLogFile(request.target, {
        opened: () => send({ kind: "opened" }),
        failed: (error) => send({ kind: "failed", message: error instanceof Error ? error.message : String(error) }),
      })
    } else {
      void file.close()
      // Ends this thread only. Its end tells the owner that the file is closed.
      process.exit(0)
    }
  })
}

// A data URL, as the hard-exit clock's Worker has, so the writer needs no
// entry of its own in a compiled build.
const LOG_WRITER_URL = `data:text/javascript,${encodeURIComponent(`${LOG_FILE_SOURCE} (${logWriterThread.toString()})(openLogFile)`)}`

/** The sink that hands each line to a thread of its own, which writes the
 *  lines in call order as `openLogFile` does, so a file system that stands
 *  still never holds the calling event loop (ARCH-RUNTIME-093).
 *
 *  Lines that wait hold at most `QUEUE_BYTES`. A line beyond that is dropped
 *  and counted, and once the queue is empty `droppedLine` states the count in
 *  one line. An exit of the process, `drain`, and `close` each wait for the
 *  queue, at most `WRITER_WAIT_MS`, so only a kill, a crash, or a power loss, or a writer
 *  that is held for longer, loses lines. A writer thread that dies is reported
 *  once and never replaced: every later line is dropped. */
export function startLogWriter(target: LogFileTarget, events: LogFileEvents, droppedLine: (records: number) => string | null): LogSink {
  // The bytes of the lines that wait. This thread adds and the writer thread
  // subtracts, and it wakes the waiters each time the queue empties.
  const queued = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const worker = createBoundedWorkerSpawner("log-writer")(LOG_WRITER_URL, { name: "flywheel-log-writer", ref: false, smol: true })
  const ended = Promise.withResolvers<void>()
  let alive = true
  let closing = false
  let dropped = 0

  const post = (line: string): void => {
    Atomics.add(queued, 0, Buffer.byteLength(line))
    worker.postMessage(line, [])
  }
  const reportDropped = (): void => {
    if (!alive || dropped === 0) return
    const line = droppedLine(dropped)
    dropped = 0
    if (line !== null) post(line)
  }
  const queueEmpty = async (): Promise<void> => {
    for (let bytes = Atomics.load(queued, 0); bytes > 0; bytes = Atomics.load(queued, 0)) await Atomics.waitAsync(queued, 0, bytes).value
  }
  /** Blocks this thread until the queue is empty, and answers whether it is. */
  const holdUntilEmpty = (deadline: number): boolean => {
    for (let bytes = Atomics.load(queued, 0); bytes > 0; bytes = Atomics.load(queued, 0)) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) return false
      Atomics.wait(queued, 0, bytes, remaining)
    }
    return true
  }
  /** Blocks this thread until the queue and the report of its dropped lines
   *  are written, at most `WRITER_WAIT_MS`. */
  const drain = (): void => {
    const deadline = performance.now() + WRITER_WAIT_MS
    if (!holdUntilEmpty(deadline)) return
    reportDropped()
    holdUntilEmpty(deadline)
  }
  const end = (failure?: Error): void => {
    if (!alive) return
    alive = false
    process.off("exit", drain)
    // Nothing takes the lines that still wait, so no waiter stays for them.
    Atomics.store(queued, 0, 0)
    Atomics.notify(queued, 0)
    if (failure) events.failed(failure)
    // From a macrotask, as `terminateWorker` does, so that the owner goes on
    // off the native stack that tears the thread down.
    setTimeout(ended.resolve, 0)
  }

  worker.addEventListener("message", (event: MessageEvent<WriterEvent>) => {
    if (event.data.kind === "opened") events.opened()
    else events.failed(new Error(event.data.message))
  })
  worker.addEventListener("error", (event) => { end(new Error(`the log writer thread failed: ${event.message}`)) })
  worker.addEventListener("close", () => { end(closing ? undefined : new Error("the log writer thread ended")) })
  worker.postMessage({ kind: "open", target, queued } satisfies WriterRequest, [])
  process.on("exit", drain)

  const finish = async (): Promise<void> => {
    await queueEmpty()
    reportDropped()
    if (alive) worker.postMessage({ kind: "close" } satisfies WriterRequest, [])
    await ended.promise
  }

  return {
    write(line) {
      if (!alive) return
      if (Atomics.load(queued, 0) + Buffer.byteLength(line) > QUEUE_BYTES) {
        dropped += 1
        if (dropped === 1) void queueEmpty().then(reportDropped)
        return
      }
      post(line)
    },
    drain,
    async close() {
      closing = true
      // The deadline's timer also keeps the process alive for this wait, which
      // neither the unreferenced thread nor a wait on the queue does. A wait
      // that times out leaves the exit handler in place, so that an exit still
      // waits for the queued lines.
      await withDeadline(finish(), WRITER_WAIT_MS).catch(events.failed)
    },
  }
}
