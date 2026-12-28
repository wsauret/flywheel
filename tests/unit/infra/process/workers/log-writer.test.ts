import { afterEach, describe, expect, it, jest, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { DebugLog, scanDebugLogFiles } from "../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { startLogWriter } from "../../../../../src/infra/process/workers/log-writer.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()

afterEach(() => Log.closeGlobal())

function jsonlFiles(baseDir: string): string[] {
  const logDir = path.join(baseDir, ".flywheel", "log")
  return fs.readdirSync(logDir).map((name) => path.join(logDir, name))
}

/** Starts a sink on the writer thread, as the account process and the
 *  executor do. */
async function openWriter(options: Parameters<typeof DebugLog.init>[0]): Promise<void> {
  await DebugLog.init({ ...options, openSink: startLogWriter })
}

/** The process exit handler that `start` installs. */
async function exitHandlerOf(start: () => Promise<void>): Promise<() => void> {
  const before = new Set(process.listeners("exit"))
  await start()
  const [handler, ...others] = process.listeners("exit").filter((listener) => !before.has(listener))
  if (handler === undefined || others.length > 0) throw new Error("the writer installs exactly one exit handler")
  return () => { handler(0) }
}

/** A line, or an instruction to the writer thread. */
type HeldMessage = string | { readonly kind: string }

/** A writer thread that never takes a message, as one does whose file call
 *  the kernel holds. */
class HeldWorker extends EventTarget {
  static live: HeldWorker | undefined
  readonly posted: HeldMessage[] = []
  constructor() {
    super()
    HeldWorker.live = this
  }
  postMessage(message: HeldMessage): void { this.posted.push(message) }
  terminate(): void {}
}

function holdWorkers(): Disposable {
  const original = globalThis.Worker
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: HeldWorker })
  return { [Symbol.dispose]: () => {
    HeldWorker.live?.dispatchEvent(new Event("close"))
    HeldWorker.live = undefined
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: original })
  } }
}

function heldLines(): HeldMessage[] {
  return (HeldWorker.live?.posted ?? []).filter((message) => typeof message === "string")
}

/** The `order` of the first record in a file's text. */
function firstOrder(text: string): number {
  return Number(/"order":(\d+)/.exec(text)?.[1])
}

function sinkWarnings(stderr: { readonly mock: { readonly calls: readonly unknown[][] } }): string[] {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.startsWith("debug log write failed"))
}

describe("the log writer thread", () => {
  it("writes the records in call order under the main thread's file names, with no file call on the calling thread", async () => {
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    await openWriter({ stateDir: projectStateDir(baseDir), maxFileBytes: 2048 })
    using open = spyOn(fs, "openSync")
    using write = spyOn(fs, "writeSync")
    for (let order = 0; order < 200; order += 1) DebugLog.record({ type: "startup.finished", payload: { order, text: "\u00e9\u{1D11E}" } })
    await DebugLog.close()

    expect(open).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    const files = jsonlFiles(baseDir)
    expect(files.length).toBeGreaterThan(1)
    for (const file of files) expect(path.basename(file)).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d+Z-${process.pid}-0-[0-9a-f-]{36}\\.jsonl$`))
    // Two files can share a launch millisecond in their names, so each file
    // is placed by its first record.
    const payloads = files
      .map((file) => fs.readFileSync(file, "utf8"))
      .sort((a, b) => firstOrder(a) - firstOrder(b))
      .flatMap((text) => text.trimEnd().split("\n").map((line) => JSON.parse(line).payload))
    expect(payloads).toEqual(Array.from({ length: 200 }, (_, order) => ({ order, text: "\u00e9\u{1D11E}" })))
  })

  it("sweeps retention after the writer opens its file, and close waits for the sweep", async () => {
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    const logDir = path.join(baseDir, ".flywheel", "log")
    fs.mkdirSync(logDir, { recursive: true })
    const closed = "2026-01-01T000000000Z-4000000-0-run.jsonl"
    fs.writeFileSync(path.join(logDir, closed), "x".repeat(500))

    await openWriter({ stateDir: projectStateDir(baseDir), retentionBytes: 100 })
    DebugLog.record({ type: "startup.finished" })
    await DebugLog.close()

    expect(fs.readdirSync(logDir)).toHaveLength(1)
    expect(fs.readdirSync(logDir)).not.toContain(closed)
  })

  it("drops the records beyond its bound and reports their count in one record after the queue empties", async () => {
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    await openWriter({ stateDir: projectStateDir(baseDir) })
    const beyond = "x".repeat(4 * 1024 * 1024)

    DebugLog.record({ type: "startup.finished", payload: { order: 1 } })
    for (let count = 0; count < 3; count += 1) DebugLog.record({ type: "startup.finished", payload: { beyond } })
    DebugLog.record({ type: "startup.finished", payload: { order: 2 } })
    await DebugLog.close()

    expect([...scanDebugLogFiles(jsonlFiles(baseDir))].map((record) => [record.type, record.payload])).toEqual([
      ["startup.finished", { order: 1 }],
      ["startup.finished", { order: 2 }],
      ["log.warn", { service: "debug-log", message: "diagnostic records dropped because the log writer fell behind", records: 3 }],
    ])
  })

  it("counts the lines that still wait toward the bound", async () => {
    using _stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    using _held = holdWorkers()
    await openWriter({ stateDir: projectStateDir(temporaryDirectory("flywheel-log-writer-")) })
    const mebibyte = "x".repeat(1024 * 1024)

    for (let count = 0; count < 6; count += 1) DebugLog.record({ type: "startup.finished", payload: { mebibyte } })

    // Each line is a little over 1 MiB, so four of them pass 4 MiB.
    expect(heldLines()).toHaveLength(3)
  })

  it.each(["an exit", "a drain"])("%s waits until every queued record is in the file", async (by) => {
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    const exit = await exitHandlerOf(() => openWriter({ stateDir: projectStateDir(baseDir) }))
    for (let order = 0; order < 500; order += 1) DebugLog.record({ type: "startup.finished", payload: { order } })

    {
      // The bound has its own case. Here the clock stands still, so a machine
      // that pauses the writer for a second cannot end the wait early.
      using _clock = spyOn(performance, "now").mockReturnValue(0)
      if (by === "an exit") exit()
      else DebugLog.drain()
    }

    expect([...scanDebugLogFiles(jsonlFiles(baseDir))].map((record) => record.payload)).toEqual(Array.from({ length: 500 }, (_, order) => ({ order })))
    const handlers = process.listenerCount("exit")
    await DebugLog.close()
    expect(process.listenerCount("exit")).toBe(handlers - 1)
  })

  it.each(["an exit", "a drain"])("%s waits at most one second for a writer that does not answer", async (by) => {
    using _stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    using _held = holdWorkers()
    const exit = await exitHandlerOf(() => openWriter({ stateDir: projectStateDir(temporaryDirectory("flywheel-log-writer-")) }))
    DebugLog.record({ type: "startup.finished" })
    let now = 0
    using _clock = spyOn(performance, "now").mockImplementation(() => now)
    using wait = spyOn(Atomics, "wait").mockImplementation((_array: Int32Array | BigInt64Array, _index: number, _value: number | bigint, timeout?: number) => {
      now += timeout ?? Number.POSITIVE_INFINITY
      return "timed-out"
    })

    if (by === "an exit") exit()
    else DebugLog.drain()

    expect(wait).toHaveBeenCalled()
    expect(now).toBe(1_000)
  })

  it("close waits at most one second for a writer that does not answer, says so, and leaves the exit its own wait until the writer ends", async () => {
    using stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    using _held = holdWorkers()
    const handlers = process.listenerCount("exit")
    await openWriter({ stateDir: projectStateDir(temporaryDirectory("flywheel-log-writer-")) })
    DebugLog.record({ type: "startup.finished" })
    jest.useFakeTimers()
    try {
      let closed = false
      const closing = DebugLog.close().then(() => { closed = true })
      jest.advanceTimersByTime(999)
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
      expect(closed).toBe(false)
      jest.advanceTimersByTime(1)
      await closing
    } finally {
      jest.useRealTimers()
    }
    expect(process.listenerCount("exit")).toBe(handlers + 1)
    HeldWorker.live?.dispatchEvent(new Event("close"))
    expect(process.listenerCount("exit")).toBe(handlers)
    expect(sinkWarnings(stderr)).toHaveLength(1)
  })

  it("a writer that dies is named once on stderr, and later records are dropped without a throw or a fallback", async () => {
    using stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    using _held = holdWorkers()
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    await Log.init({ stateDir: projectStateDir(baseDir), openSink: startLogWriter })
    const directory = spyOn(DebugLog, "openDirectory")
    try {
      Log.create({ service: "dead-writer" }).warn("before the death")
      HeldWorker.live?.dispatchEvent(new Event("close"))
      const posted = heldLines().length
      expect(() => {
        for (let count = 0; count < 3; count += 1) Log.create({ service: "dead-writer" }).warn("after the death")
      }).not.toThrow()

      expect(heldLines()).toHaveLength(posted)
      expect(directory).not.toHaveBeenCalled()
      expect(jsonlFiles(baseDir)).toEqual([])
      await Log.closeGlobal()
      expect(sinkWarnings(stderr)).toHaveLength(1)
    } finally {
      directory.mockRestore()
    }
  })

  it("a file that the writer cannot open is named once on stderr", async () => {
    using stderr = spyOn(process.stderr, "write").mockImplementation(() => true)
    const baseDir = temporaryDirectory("flywheel-log-writer-")
    await openWriter({ stateDir: projectStateDir(baseDir) })
    const logDir = path.join(baseDir, ".flywheel", "log")
    fs.rmSync(logDir, { recursive: true })

    DebugLog.record({ type: "startup.finished" })
    DebugLog.record({ type: "startup.finished" })
    await DebugLog.close()

    expect(sinkWarnings(stderr)).toHaveLength(1)
  })
})
