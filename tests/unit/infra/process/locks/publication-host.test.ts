import { describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DebugLog, type DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { openContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory.js"
import { ContainedPathError, type ContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { EditPublicationRequest } from "../../../../../src/infra/platform/files/descriptor-directory/edit-publication.js"
import { releaseLockSyncIn, registerSharedHolderIn, type LockDirectory } from "../../../../../src/infra/process/locks/lock-steps.js"
import { acquireDrainedGateIn, acquireLock, acquireLockIn, LockRefusal, releaseLock, releaseLockIn, tryAcquireLockSyncIn, withLockIn } from "../../../../../src/infra/process/locks/ownership-file-lock.js"
import { hostPublicationOnWorker, publishEditHosted } from "../../../../../src/infra/process/locks/publication-host.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

// A Worker message resumes most awaits here, and Bun 1.4.4 never settles an
// `expect(promise).resolves` that such a resumed caller makes. So each test
// awaits a value first and asserts on it after.

const temporaryDirectory = temporaryDirectories()
const LOCK = "store.lock"
/** A pid no host gives to a process. */
const DEAD_PID = 2_147_483_647
const onPosix = describe.skipIf(process.platform === "win32")

/** Hosts the steps as the account process and the executor do, and names every Worker that starts until the scope ends.
 *  The first `refusedStarts` Workers do not start. */
function hosted(platform?: NodeJS.Platform, refusedStarts = 0) {
  let refusals = refusedStarts
  const original = globalThis.Worker
  const started: Worker[] = []
  const Recording = class extends original {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      if (refusals-- > 0) throw new Error("no thread is left")
      super(specifier, options)
      started.push(this)
    }
  }
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: Recording })
  const host = hostPublicationOnWorker(platform)
  return {
    started,
    close: () => host.close(),
    async [Symbol.asyncDispose]() {
      Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: original })
      await host.close()
    },
  }
}

/** The calls that a lock step or a publication can make on its directory. */
const DIRECTORY_CALLS = ["lend", "createExclusive", "linkFile", "removeFile", "readFile", "entryNames", "openChild", "readFileSnapshot", "publishFileBytesThrough", "removeFileIfSnapshot", "hasEntry"] as const

/** One directory that the test reads and changes through `directory`. The calling thread's own calls on `watched`,
 *  which the test hands to the code under test, are named by `calls`. */
function open() {
  const path = temporaryDirectory("publication-host-")
  const directory = openContainedDirectory(path, [])
  const watched = openContainedDirectory(path, [])
  const spies = DIRECTORY_CALLS.map((name) => ({ name, spy: spyOn(watched, name) }))
  return {
    path, directory, watched,
    calls: () => spies.filter(({ spy }) => spy.mock.calls.length > 0).map(({ name }) => name),
    [Symbol.dispose]: () => { directory.close(); watched.close() },
  }
}

/** What the promise rejects with, or undefined. */
const failure = (promise: Promise<unknown>): Promise<Error | undefined> => promise.then(() => undefined, (error: Error) => error)

/** Takes the lock and releases it, and names the caller in `order` while it holds the lock. */
async function takeTurn(directory: LockDirectory, order: string[], caller: string, baseDelayMs?: number): Promise<void> {
  const hold = await acquireLockIn(directory, LOCK, baseDelayMs)
  order.push(caller)
  await releaseLockIn(directory, hold)
}

/** A replacement of `name` in `directory` that admits what it holds now, or a deletion without `text`. */
function change(directory: ContainedDirectory, name: string, text: string | undefined, missingDirectories: readonly string[] = []): EditPublicationRequest {
  return {
    path: name, name, missingDirectories, maxBytes: 1024, metadata: undefined,
    admitted: missingDirectories.length > 0 ? undefined : directory.readFileSnapshot(name, 1024),
    bytes: text === undefined ? undefined : Buffer.from(text),
  }
}

onPosix("awaited lock steps on the publication Worker", () => {
  test("the calling thread only lends its directory, and two acquisitions of one lock exclude each other and the calling thread", async () => {
    await using _host = hosted()
    using held = open()
    const directory = held.watched
    const first = await acquireLockIn(directory, LOCK, 1)
    const order: string[] = []
    const second = acquireLockIn(directory, LOCK, 1).then((hold) => {
      order.push("second acquired")
      return hold
    })
    expect(JSON.parse(readFileSync(join(held.path, LOCK), "utf8"))).toMatchObject({ pid: process.pid, owner: first.owner })
    expect(tryAcquireLockSyncIn(held.directory, LOCK)).toBeUndefined()
    order.push("first releases")
    await releaseLockIn(directory, first)
    const taken = await second
    expect(order).toEqual(["first releases", "second acquired"])
    expect(JSON.parse(readFileSync(join(held.path, LOCK), "utf8"))).toMatchObject({ owner: taken.owner })
    await releaseLockIn(directory, taken)
    expect(readdirSync(held.path)).toEqual([])
    expect(held.calls()).toEqual(["lend"])
  })

  // Many chats that start a turn at one moment take one profile's lock. Each hold is short, but a hold and its
  // waiters take turns with the Worker, so a waiter must not spend its retries while the holds before it end.
  test("no acquisition of one lock is refused while the acquisitions of this process before it take and release it", async () => {
    await using _host = hosted()
    using held = open()
    let holders = 0
    const holdersSeen: number[] = []
    const outcomes = await Promise.all(Array.from({ length: 60 }, () => failure((async () => {
      const hold = await acquireLockIn(held.directory, LOCK)
      holdersSeen.push(++holders)
      await Promise.resolve()
      holders--
      await releaseLockIn(held.directory, hold)
    })())))
    expect(outcomes.filter((outcome) => outcome !== undefined)).toEqual([])
    expect(holdersSeen).toEqual(Array.from({ length: 60 }, () => 1))
    expect(readdirSync(held.path)).toEqual([])
  })

  // The line sees no release by another process or by a synchronous holder, so its waiters end their ladders together.
  test("a waiter whose ladder ends attempts the lock itself, so every waiter takes a lock that was just released", async () => {
    await using _host = hosted()
    using held = open()
    const outside = tryAcquireLockSyncIn(held.directory, LOCK)
    const order: string[] = []
    let laddersEnd = false
    // The first waiter retries through `directory`, so a waiter behind it asks through `watched` only for its last attempt.
    spyOn(held.watched, "lend").mockImplementation(() => {
      if (laddersEnd && outside && order.length === 0) releaseLockSyncIn(held.directory, outside)
      return held.directory.lend()
    })
    const waiting = [held.directory, ...Array.from({ length: 6 }, () => held.watched)].map((directory) => failure(takeTurn(directory, order, "waiter", 0)))
    laddersEnd = true
    expect(await Promise.all(waiting)).toEqual(waiting.map(() => undefined))
    expect(readdirSync(held.path)).toEqual([])
  })

  test("a caller that arrives with a release does not take the lock before the caller that waits for it", async () => {
    await using _host = hosted()
    using held = open()
    const { directory } = held
    const order: string[] = []
    const hold = await acquireLockIn(directory, LOCK)
    const waiter = takeTurn(directory, order, "waiter")
    // The Worker answers in order, so the waiter knows that the lock is held once this later step is answered.
    await releaseLockIn(directory, { name: "other.lock", owner: "nobody" })
    const released = releaseLockIn(directory, hold)
    await Promise.all([released, takeTurn(directory, order, "newcomer"), waiter])
    expect(order).toEqual(["waiter", "newcomer"])
  })

  // Only Linux holds a kernel lock, through an open descriptor, for as long as a record lasts.
  test.skipIf(process.platform !== "linux")("the release of a lock that was taken before the Worker started closes the descriptor of its kernel lock", async () => {
    using held = open()
    const early = await acquireLockIn(held.directory, LOCK, 1)
    await using _host = hosted()
    await releaseLockIn(held.directory, await acquireLockIn(held.directory, "other.lock", 1))
    const descriptors = () => readdirSync("/proc/self/fd").length
    const before = descriptors()
    await releaseLockIn(held.directory, early)
    expect(descriptors()).toBe(before - 1)
    expect(readdirSync(held.path)).toEqual([])
  })

  test("a lock by path is released when the promise resolves, and only for its owner", async () => {
    await using host = hosted()
    const path = join(temporaryDirectory("publication-host-"), LOCK)
    const lock = await acquireLock(path, 1)
    await releaseLock({ path, owner: "another owner" })
    expect(existsSync(path)).toBe(true)
    await releaseLock(lock)
    expect(existsSync(path)).toBe(false)
    expect(host.started).toHaveLength(1)
  })

  test("a step of a lock by path runs in the directory that the path named when the step was asked for", async () => {
    await using _host = hosted()
    const root = temporaryDirectory("publication-host-")
    const [parent, moved] = [join(root, "parent"), join(root, "moved")]
    mkdirSync(parent)
    const path = join(parent, LOCK)
    const acquiring = acquireLock(path, 1)
    renameSync(parent, moved)
    mkdirSync(parent)
    const lock = await acquiring
    expect(readdirSync(moved)).toEqual([LOCK])
    expect(readdirSync(parent)).toEqual([])
    renameSync(join(moved, LOCK), path)
    const releasing = releaseLock(lock)
    renameSync(parent, join(root, "released"))
    mkdirSync(parent)
    await releasing
    expect(readdirSync(join(root, "released"))).toEqual([])
  })

  test("a lock by path leaves no descriptor open, and an absent parent keeps its error code", async () => {
    await using _host = hosted()
    const root = temporaryDirectory("publication-host-")
    const path = join(root, LOCK)
    await releaseLock(await acquireLock(path, 1))
    const before = readdirSync("/dev/fd").length
    for (let cycle = 0; cycle < 20; cycle++) await releaseLock(await acquireLock(path, 1))
    expect(readdirSync("/dev/fd").length - before).toBeLessThan(20)
    const absent = await failure(acquireLock(join(root, "absent", LOCK), 1))
    expect(absent).toMatchObject({ code: "ENOENT" })
  })

  test("a live process's record refuses, a foreign object refuses at once, and each refusal keeps its kind", async () => {
    await using _host = hosted()
    using held = open()
    writeFileSync(join(held.path, LOCK), JSON.stringify({ pid: process.ppid, owner: "another process" }))
    const live = await failure(acquireLockIn(held.directory, LOCK, 0))
    expect(live).toBeInstanceOf(LockRefusal)
    expect(live).toMatchObject({ clearsItself: true, message: expect.stringContaining(`pid ${process.ppid} holds it and is running`) })
    writeFileSync(join(held.path, "foreign.lock"), "x".repeat(5000))
    // The backoff outlasts the test, so a refusal of the first caller must wake the caller behind it.
    const refusals = await Promise.all([1, 2].map(() => failure(acquireLockIn(held.directory, "foreign.lock", 60_000))))
    for (const foreign of refusals) {
      expect(foreign).toBeInstanceOf(LockRefusal)
      expect(foreign).toMatchObject({ clearsItself: false, message: expect.stringContaining("foreign object") })
    }
  })

  test("a reclaim of a gone holder's lock is recorded in the log of the thread that asked, under its session", async () => {
    await using _host = hosted()
    using held = open()
    writeFileSync(join(held.path, LOCK), JSON.stringify({ pid: DEAD_PID, owner: "gone" }))
    const records: DebugLogRecordInput[] = []
    using _record = spyOn(DebugLog, "record").mockImplementation((record) => { records.push(record) })
    const hold = await Log.runWithSession("session-a", () => acquireLockIn(held.directory, LOCK, 1))
    await releaseLockIn(held.directory, hold)
    expect(records).toEqual([{ type: "log.info", sessionId: "session-a", payload: { service: "ownership-file-lock", message: "reclaimed a lock whose holder is gone", lock: LOCK, pid: DEAD_PID, proof: "absent" } }])
  })

  test("a gate drains on the Worker: it waits for a shared holder and is taken once the holder left", async () => {
    await using _host = hosted()
    using held = open()
    const shared = registerSharedHolderIn(held.directory, LOCK)
    const refused = await failure(acquireDrainedGateIn(held.watched, LOCK, 0))
    expect(refused).toMatchObject({ message: expect.stringContaining(`shared holders remain (pids ${process.pid})`) })
    held.directory.removeFile(`${LOCK}.shared.${shared.owner}`)
    const gate = await acquireDrainedGateIn(held.watched, LOCK, 0)
    await releaseLockIn(held.directory, gate)
    expect(held.calls()).toEqual(["lend"])
  })

  test("a window that must not yield runs every step on the calling thread", async () => {
    await using _host = hosted()
    using held = open()
    const inside = await withLockIn(held.watched, LOCK, () => existsSync(join(held.path, LOCK)))
    expect(inside).toBe(true)
    expect(held.calls()).toContain("linkFile")
    expect(held.calls()).not.toContain("lend")
    expect(readdirSync(held.path)).toEqual([])
  })
})

onPosix("edit publication on the publication Worker", () => {
  // A deletion reads back that nothing holds the name, so a creation that lands before that read makes it fail.
  test("a creation cannot land between a deletion of the same path and its read back", async () => {
    await using _host = hosted()
    using held = open()
    writeFileSync(join(held.path, "a.txt"), "before")
    const deletion = change(held.directory, "a.txt", undefined)
    const creation = { ...change(held.directory, "a.txt", "created"), admitted: undefined }
    const [deleted, created] = await Promise.all([publishEditHosted(held.watched, deletion), publishEditHosted(held.watched, creation)])
    expect(deleted).toEqual({ status: "published", after: undefined })
    expect(created).toMatchObject({ status: "published", after: { linkCount: 1 } })
    expect(readFileSync(join(held.path, "a.txt"), "utf8")).toBe("created")
  })

  test("the second of two publications that admitted the same file is refused as a conflict, and the first reads back its own bytes", async () => {
    await using _host = hosted()
    using held = open()
    writeFileSync(join(held.path, "a.txt"), "before", { mode: 0o640 })
    const directory = held.watched
    const [first, second] = [change(held.directory, "a.txt", "first"), change(held.directory, "a.txt", "second")]
    const [landed, refused] = await Promise.all([publishEditHosted(directory, first), publishEditHosted(directory, second)])
    const { ino, dev } = statSync(join(held.path, "a.txt"))
    expect(landed).toEqual({ status: "published", after: { identity: `${dev}:${ino}`, linkCount: 1, executable: false, metadata: { kind: "posix", mode: 0o640 } } })
    expect(refused).toMatchObject({ status: "not_applied", error: { message: "a.txt no longer matches the object this publication admitted" } })
    expect("error" in refused && refused.error).toBeInstanceOf(ContainedPathError)
    expect(readFileSync(join(held.path, "a.txt"), "utf8")).toBe("first")
    expect(readdirSync(held.path)).toEqual(["a.txt"])
    expect(held.calls()).toEqual(["lend"])
  })

  test("a new file below missing directories, and a deletion, are published and read back through the lent directory", async () => {
    await using _host = hosted()
    using held = open()
    expect(await publishEditHosted(held.directory, change(held.directory, "new.txt", "new", ["one", "two"]))).toMatchObject({ status: "published", after: { metadata: { kind: "posix", mode: 0o666 & ~process.umask() } } })
    expect(readFileSync(join(held.path, "one", "two", "new.txt"), "utf8")).toBe("new")
    writeFileSync(join(held.path, "old.txt"), "old")
    expect(await publishEditHosted(held.directory, change(held.directory, "old.txt", undefined))).toEqual({ status: "published", after: undefined })
    expect(readdirSync(held.path)).toEqual(["one"])
    // The lender still holds its own directory.
    expect(held.directory.entryNames()).toEqual(["one"])
  })

  test.each([{ thread: "the Worker", platform: undefined }, { thread: "the calling thread", platform: "win32" as const }])("a refused publication on $thread names its error's code, and is indeterminate once directories may exist", async ({ platform }) => {
    await using _host = hosted(platform)
    using held = open()
    const long = "n".repeat(300)
    const refused = await publishEditHosted(held.directory, { ...change(held.directory, "a.txt", "text"), name: long })
    expect(refused).toMatchObject({ status: "not_applied", error: { code: "ENAMETOOLONG", cause: { code: "ENAMETOOLONG" } } })
    const nested = await publishEditHosted(held.directory, { ...change(held.directory, "a.txt", "text", ["made"]), name: long })
    expect(nested).toMatchObject({ status: "indeterminate", error: { code: "ENAMETOOLONG" } })
    expect(readdirSync(held.path)).toEqual(["made"])
  })

  test("a Worker that ends fails the step that it holds, and the next step runs on another Worker", async () => {
    await using host = hosted()
    using held = open()
    const lost = failure(publishEditHosted(held.directory, change(held.directory, "a.txt", "lost")))
    host.started[0]?.terminate()
    expect(await lost).toMatchObject({ message: "the file-publication Worker ended before it answered" })
    const hold = await acquireLockIn(held.directory, LOCK, 1)
    await releaseLockIn(held.directory, hold)
    expect(host.started).toHaveLength(2)
  })

  test("a start that fails is recorded once, although the next step starts another Worker", async () => {
    using warn = spyOn(Log.create({ service: "publication-host" }), "warn").mockImplementation(() => {})
    await using host = hosted(undefined, 1)
    using held = open()
    await releaseLockIn(held.directory, await acquireLockIn(held.directory, LOCK, 1))
    expect(host.started).toHaveLength(1)
    expect(warn.mock.calls).toEqual([["the publication Worker did not start", { error: "no thread is left" }]])
  })
})

describe("a process without the publication Worker", () => {
  test.each([
    { waits: "an acquisition", take: async (directory: LockDirectory) => { await releaseLockIn(directory, await acquireLockIn(directory, LOCK, 1)) } },
    { waits: "a window that must not yield", take: (directory: LockDirectory) => withLockIn(directory, LOCK, () => {}, 1) },
  ])("the backoff of $waits begins with its own attempt, not after the attempts of the other callers in the turn", async ({ take }) => {
    using at = open()
    const holder = tryAcquireLockSyncIn(at.directory, LOCK)
    const armed = spyOn(globalThis, "setTimeout")
    try {
      const first = take(at.directory)
      const armedByFirst = armed.mock.calls.length
      const second = take(at.directory)
      const armedByBoth = armed.mock.calls.length
      if (holder) releaseLockSyncIn(at.directory, holder)
      await Promise.all([first, second])
      expect([armedByFirst, armedByBoth]).toEqual([1, 2])
    } finally {
      armed.mockRestore()
    }
  })

  test("on Windows no Worker starts, and every step runs on the calling thread", async () => {
    await using host = hosted("win32")
    using held = open()
    const directory = held.watched
    const hold = await acquireLockIn(directory, LOCK, 1)
    await releaseLockIn(directory, hold)
    expect(await publishEditHosted(directory, change(held.directory, "a.txt", "text"))).toMatchObject({ status: "published" })
    expect(held.calls()).toContain("publishFileBytesThrough")
    expect(held.calls()).not.toContain("lend")
    expect(host.started).toEqual([])
  })

  test.skipIf(process.platform === "win32")("a closed host ends its Worker after the steps it was given, and later steps run on the calling thread", async () => {
    await using host = hosted()
    using held = open()
    const ended = new Promise<void>((resolve) => { host.started[0]?.addEventListener("close", () => resolve()) })
    const last = publishEditHosted(held.directory, change(held.directory, "a.txt", "text"))
    await host.close()
    await ended
    expect(await last).toMatchObject({ status: "published" })
    const directory = held.watched
    await releaseLockIn(directory, await acquireLockIn(directory, LOCK, 1))
    expect(held.calls()).toContain("linkFile")
    expect(host.started).toHaveLength(1)
  })
})
