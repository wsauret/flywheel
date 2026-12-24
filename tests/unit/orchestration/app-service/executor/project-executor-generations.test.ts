import { describe, expect, test } from "bun:test"
import type { ProjectStateResult } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { fixture, servedAfter, settle, STABLE_LIFETIME_MS } from "../_executor-generations-fixture.js"
import { executionAskerOf } from "../../../../../src/orchestration/app-service/executor/project-executor-generations.js"

/** What became of one input: the generation that served it, or its refusal. */
interface InputOutcome {
  served?: number
  refused?: unknown
}

/** One recovery write result, what the log keeps of it, and the cause a person reads. */
interface RecoveryFailureCase {
  readonly result: ProjectStateResult
  readonly logged: string
  readonly cause: string | undefined
}

describe("executor generations", () => {
  test("repeated early deaths back off from one second, doubling to thirty, and input is delayed, never refused", async () => {
    const f = fixture()
    const waits: number[] = []
    for (let death = 0; death < 7; death++) {
      f.latest().die("stopped by signal SIGKILL")
      await settle()
      waits.push(await servedAfter(f))
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
    expect(f.executors).toHaveLength(8)
    expect(f.records.filter(([, message]) => message.startsWith("executor restart"))).toEqual(waits.map((delayMs, index) =>
      ["info", "executor restarting", { after: index + 1, cause: "stopped by signal SIGKILL", earlyDeaths: index + 1, delayMs }]))
  })

  test("the notice shows only while a restart is scheduled, until its generation reports ready, and a stable generation ends the count", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().ready()
    await settle()
    // One early death that recovers is invisible.
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const first = f.generations.serving("person")
    await f.clock.advance(1_000)
    f.latest().ready()
    await first
    await settle()
    expect(f.published).toEqual([])
    // The second early death with no input waiting is not a restart yet.
    f.latest().die("exited with code 1")
    await settle()
    expect(f.generations.state).toEqual({ kind: "serving" })
    // Input schedules the restart, and the notice names the recorded cause.
    let served = false
    const second = f.generations.serving("person").then((generation) => { served = true; return generation })
    await settle()
    // The streak began with the first early death, at the start of the clock.
    expect(f.generations.state).toEqual({ kind: "restarting", since: 0, cause: "exited with code 1" })
    await f.clock.advance(2_000)
    // The restarted generation is not ready yet, so the input waits and the notice stays.
    expect(f.executors).toHaveLength(3)
    expect(served).toBe(false)
    expect(f.generations.state.kind).toBe("restarting")
    f.latest().ready()
    expect(await second).toBe(f.generations.current)
    expect(f.generations.state).toEqual({ kind: "serving" })
    // The count is kept until a generation lives the stable lifetime, so the
    // next early death with a restart scheduled raises the notice again at once.
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const third = f.generations.serving("person")
    await settle()
    expect(f.generations.state).toEqual({ kind: "restarting", since: 0, cause: "stopped by signal SIGKILL" })
    await f.clock.advance(4_000)
    f.latest().ready()
    await third
    await f.clock.advance(STABLE_LIFETIME_MS)
    expect(f.published.at(-1)).toEqual({ kind: "serving" })
    // A generation that lived that long does not count: it comes back at once.
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const fourth = f.generations.serving("person")
    await settle()
    expect(f.executors).toHaveLength(5)
    f.latest().ready()
    expect((await fourth).generation).toBe(5)
  })

  test("the stable lifetime counts from ready, so a slow opening never clears the notice or resets the backoff", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().ready()
    await settle()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const input = f.generations.serving("person")
    await f.clock.advance(1_000)
    expect(f.executors).toHaveLength(2)
    // The restarted generation opens for longer than the stable lifetime and
    // dies before it reports ready: an early death all the same.
    await f.clock.advance(STABLE_LIFETIME_MS + 1_000)
    f.latest().die("could not start")
    await settle()
    expect(f.generations.state).toEqual({ kind: "restarting", since: 0, cause: "could not start" })
    await f.clock.advance(1_999)
    expect(f.executors).toHaveLength(2)
    await f.clock.advance(1)
    expect(f.executors).toHaveLength(3)
    // The next one reports ready after another slow opening and dies thirty
    // seconds later, which is still an early death.
    await f.clock.advance(STABLE_LIFETIME_MS)
    f.latest().ready()
    await input
    await f.clock.advance(30_000)
    f.latest().die("exited with code 1")
    await settle()
    const next = f.generations.serving("person")
    await settle()
    expect(f.generations.state).toEqual({ kind: "restarting", since: 0, cause: "exited with code 1" })
    await f.clock.advance(3_999)
    expect(f.executors).toHaveLength(3)
    await f.clock.advance(1)
    expect(f.executors).toHaveLength(4)
    f.latest().ready()
    await next
  })

  test("a generation that dies before it reports ready keeps the input waiting, and the next ready generation serves it", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().ready()
    await settle()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const input: InputOutcome = {}
    void f.generations.serving("person").then((generation) => { input.served = generation.generation }, (error: unknown) => { input.refused = error })
    await f.clock.advance(1_000)
    expect(f.executors).toHaveLength(2)
    // The restarted generation dies while it opens. The restart stays
    // scheduled: that generation is recovered, and the next one starts after
    // the next backoff step. Its startup error reaches no input.
    f.latest().die("could not start")
    await settle()
    expect(f.generations.restartScheduled).toBe(true)
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1", "generation.close:2", "generation.recover:2"])
    await f.clock.advance(1_999)
    expect(f.executors).toHaveLength(2)
    await f.clock.advance(1)
    expect(f.executors).toHaveLength(3)
    expect(input).toEqual({})
    // Other work joins the same restart instead of being refused.
    const other = f.generations.serving()
    f.latest().ready()
    expect((await other).generation).toBe(3)
    expect(input).toEqual({ served: 3 })
    expect(f.generations.restartScheduled).toBe(false)
  })

  test("a generation that dies before it reports ready publishes no cleared notice before the next one starts", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().ready()
    await settle()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const first = f.generations.serving("person")
    await f.clock.advance(1_000)
    f.latest().ready()
    await first
    f.latest().die("exited with code 1")
    await settle()
    const input = f.generations.serving("person")
    await f.clock.advance(2_000)
    expect(f.executors).toHaveLength(3)
    f.latest().die("could not start")
    await settle()
    await f.clock.advance(4_000)
    expect(f.executors).toHaveLength(4)
    // The notice changed its cause, and never cleared between the death and the next start.
    expect(f.published).toEqual([
      { kind: "restarting", since: 0, cause: "exited with code 1" },
      { kind: "restarting", since: 0, cause: "could not start" },
    ])
    f.latest().ready()
    await input
    expect(f.published.at(-1)).toEqual({ kind: "serving" })
    expect(f.published).toHaveLength(3)
  })

  test("a generation that reports ready proves the build, one that ends before ready counts against it, and an end during the close counts nothing", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().die("could not start")
    await settle()
    void f.generations.serving("person").catch(() => {})
    await f.clock.advance(1_000)
    f.latest().ready()
    await settle()
    // An end after ready is the executor's crash, never a failed open.
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    void f.generations.serving("person").catch(() => {})
    await f.clock.advance(2_000)
    // The close stops the generation that is opening, which the account asked for.
    await f.generations.close()

    expect(f.proofs).toEqual(["failed to open", "ready"])
  })

  test("an end before ready that the executor did not cause, such as a lost guardian, never counts against the build, and a wedge the account proved does", async () => {
    const f = fixture({ readyAtOnce: false })
    f.latest().die("lost its process guardian", false)
    await settle()
    void f.generations.serving("person").catch(() => {})
    await f.clock.advance(1_000)
    f.latest().wedge(31_000)
    await settle()

    expect(f.latest().ends()).toMatchObject([{ cause: "could not start" }])
    expect(f.proofs).toEqual(["failed to open"])
  })

  test("a crash loop never holds a planned replacement, while a recovery that runs does", async () => {
    const f = fixture({ readyAtOnce: false })
    // The first generation is still opening, below the crash-loop threshold.
    expect(f.generations.replacementHold()).toBe("opening")
    f.latest().ready()
    await settle()
    expect(f.generations.replacementHold()).toBe("live")
    f.latest().beginEnding("stopped by signal SIGKILL")
    expect(f.generations.current.recovery).toBeDefined()
    expect(f.writes).toEqual([])
    expect(f.generations.replacementHold()).toBe("recovery")
    f.latest().close({ settled: true, cause: "stopped by signal SIGKILL" })
    await settle()
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
    // Recovered and paused, with no input waiting: nothing is held.
    expect(f.generations.replacementHold()).toBeUndefined()
    const first = f.generations.serving("person")
    await settle()
    // One early death: input waiting out the backoff is an opening.
    expect(f.generations.replacementHold()).toBe("opening")
    await f.clock.advance(1_000)
    expect(f.generations.replacementHold()).toBe("opening")
    f.latest().ready()
    await first
    f.latest().die("exited with code 1")
    await settle()
    const second = f.generations.serving("person")
    await settle()
    // Two early deaths: neither the scheduled restart nor the generation it
    // starts holds a replacement.
    expect(f.generations.replacementHold()).toBeUndefined()
    await f.clock.advance(2_000)
    expect(f.executors).toHaveLength(3)
    expect(f.generations.replacementHold()).toBeUndefined()
    // The replacement proceeds: the close ends the opening generation, and
    // the waiting input hears that the project is closing.
    await f.generations.close()
    await expect(second).rejects.toThrow("This project is closing.")
  })

  test("each recovery failure class states its own cause in the user's terms, and one with no known cause states none", async () => {
    const cases: readonly RecoveryFailureCase[] = [
      { result: { kind: "failed", error: new Error("SQLITE_BUSY: database is locked") }, logged: "SQLITE_BUSY", cause: "the project's saved state could not be written" },
      { result: { kind: "refused", reason: "stale-generation" }, logged: "stale-generation", cause: undefined },
    ]
    for (const { result, logged, cause } of cases) {
      let reports = 0
      const f = fixture({ reportFault: async () => ({ kind: "sent", reportId: String(++reports) }), execution: async ({ kind }) => kind === "generation.recover" ? result : { kind: "ok" } })
      f.latest().die("stopped by signal SIGKILL")
      await settle()
      const refusal = await f.generations.serving("person").then(() => undefined, (error: unknown) => error)
      if (!(refusal instanceof Error)) throw new TypeError(`${logged} was not refused`)
      expect(f.generations.state).toEqual({ kind: "recovery_failed", report: { kind: "sent", reportId: "1" }, ...(cause === undefined ? {} : { cause }) })
      expect(reports).toBe(1)
      expect(refusal.message).toBe(`Flywheel could not restore this project's sessions.${cause === undefined ? "" : ` Cause: ${cause}.`}`)
      // The internal error reaches the log, never the person.
      expect(refusal.message).not.toContain(logged)
      expect(f.errors.some((record) => record.includes(logged))).toBe(true)
    }
  })

  test("an unsettled closure asks for fresh proof before a retry, and the next explicit input then acquires a generation", async () => {
    const f = fixture()
    const first = f.latest()
    first.proveNext({ settled: false, reason: "container 42 did not settle within 5000ms" }, { settled: true })
    first.beginEnding("stopped by signal SIGKILL")
    first.close({ settled: false, reason: "container 42 did not settle within 5000ms", cause: "stopped by signal SIGKILL" })
    await settle()
    expect(f.generations.state).toEqual({ kind: "recovery_failed", cause: "some commands it started did not stop" })
    expect(f.writes).toEqual([])
    // The container is still there on the next proof, so input is refused in the user's terms.
    await expect(f.generations.serving("person")).rejects.toThrow("Cause: some commands it started did not stop.")
    // The container has proved empty now; the next input recovers and acquires.
    expect(await servedAfter(f)).toBe(1_000)
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
    expect(f.generations.current.generation).toBe(2)
    expect(f.generations.state).toEqual({ kind: "serving" })
  })

  test("the account wake can retry a failed recovery without starting an executor", async () => {
    const attempts: number[] = []
    const f = fixture({ execution: async ({ kind, generation }) => {
      if (kind === "generation.recover") {
        attempts.push(generation)
        if (attempts.length === 1) return { kind: "failed", error: new Error("disk unavailable") }
      }
      return { kind: "ok" }
    } })
    try {
      await f.generations.serving()
      f.latest().die("stopped by signal SIGKILL")
      await settle()
      expect(f.generations.state.kind).toBe("recovery_failed")
      expect(await f.generations.repairPaused()).toBe(true)
      expect(attempts).toEqual([1, 1])
      expect(f.generations.state.kind).toBe("serving")
      expect(f.generations.restartScheduled).toBe(false)
      expect(f.executors).toHaveLength(1)
    } finally {
      await f.generations.close()
    }
  })

  test("other work waits for a scheduled restart instead of being refused, and never schedules one", async () => {
    const f = fixture()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    // Nothing scheduled: other work hears the condition in plain words that ask for nothing.
    await expect(f.generations.serving(executionAskerOf({ type: "session.delete", sessionId: "unused", inactiveBefore: 1 }))).rejects.toThrow("Flywheel's process for this project is not running now.")
    expect(f.generations.restartScheduled).toBe(false)
    const input = f.generations.serving(executionAskerOf({ type: "session.delete", sessionId: "unused" }))
    const other = f.generations.serving()
    const concurrent = f.generations.serving("person")
    expect(f.generations.restartScheduled).toBe(true)
    expect(other).toBe(input)
    expect(concurrent).toBe(input)
    await f.clock.advance(1_000)
    expect(await other).toBe(f.generations.current)
    expect(f.generations.restartScheduled).toBe(false)
    expect(f.executors).toHaveLength(2)
  })

  test("a generation proven wedged while it opens ends as one that could not start, an early death whose restart waits the first backoff step", async () => {
    const f = fixture({ readyAtOnce: false })
    await settle()
    f.latest().wedge(31_000)
    await settle()
    expect(f.latest().ends()).toEqual([{ cause: "could not start", detail: { silentMs: 31_000, missedPeriods: 30, waitedBy: ["start"] } }])
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
    const input = f.generations.serving("person")
    await f.clock.advance(999)
    expect(f.executors).toHaveLength(1)
    await f.clock.advance(1)
    f.latest().ready()
    expect((await input).generation).toBe(2)
  })

  test("while a replacement is requested, every ready generation proven wedged is ended, one a restart starts too; with none requested, the proof ends nothing", async () => {
    let requested = false
    const f = fixture({ replacementRequested: () => requested })
    await settle()
    f.latest().wedge(31_000)
    await settle()
    expect(f.latest().ends()).toEqual([])
    requested = true
    f.latest().wedge(32_000)
    await settle()
    expect(f.latest().ends()).toEqual([{ cause: "stopped answering, so Flywheel ended it", detail: { silentMs: 32_000, missedPeriods: 30, waitedBy: ["replacement"] } }])
    // The request covers the next generation with no registration of its own.
    expect(await servedAfter(f)).toBe(1_000)
    f.latest().wedge(31_000)
    await settle()
    expect(f.latest().ends()).toMatchObject([{ cause: "stopped answering, so Flywheel ended it", detail: { waitedBy: ["replacement"] } }])
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1", "generation.close:2", "generation.recover:2"])
  })

  test("while a replacement is requested, an open tab's or the runtime's ask after an end schedules nothing, so other work is answered at once and nothing is held until the close answers the ask", async () => {
    const f = fixture({ replacementRequested: () => true })
    await settle()
    f.latest().wedge(31_000)
    await settle()
    expect(f.latest().ends()).toMatchObject([{ cause: "stopped answering, so Flywheel ended it", detail: { waitedBy: ["replacement"] } }])
    // The successor opens the project, so the retiring service starts nothing for them.
    const reattach = f.generations.serving("surface")
    const continuation = f.generations.serving("runtime")
    void Promise.allSettled([reattach, continuation])
    // Nothing is scheduled, so a query is answered as in any paused project.
    expect(f.generations.restartScheduled).toBe(false)
    await expect(f.generations.serving()).rejects.toThrow("Flywheel's process for this project is not running now.")
    await expect(f.generations.serving(executionAskerOf({ type: "session.delete", sessionId: "unused", inactiveBefore: 1 }))).rejects.toThrow("Flywheel's process for this project is not running now.")
    await f.clock.advance(STABLE_LIFETIME_MS)
    expect(f.executors).toHaveLength(1)
    expect(f.generations.replacementHold()).toBeUndefined()
    await f.generations.close()
    await expect(reattach).rejects.toThrow("This project is closing.")
    await expect(continuation).rejects.toThrow("This project is closing.")
  })

  test("while a replacement is requested, a person's own input after an end restarts the executor, which an open tab's waiting ask joins", async () => {
    const f = fixture({ replacementRequested: () => true })
    await settle()
    f.latest().wedge(31_000)
    await settle()
    let reattached: number | undefined
    void f.generations.serving("surface").then((generation) => { reattached = generation.generation })
    await f.clock.advance(STABLE_LIFETIME_MS)
    // Nothing refuses the person's message: the replacement waits for its
    // opening, then cuts its work for the successor to continue.
    const message = f.generations.serving(executionAskerOf({ type: "bash.run", sessionId: "chat", command: "pwd" }))
    expect(f.generations.replacementHold()).toBe("opening")
    expect((await message).generation).toBe(2)
    await settle()
    expect(reattached).toBe(2)
    expect(f.generations.replacementHold()).toBe("live")
  })

  test("one proof ends the generation once when an interrupt and a replacement are both waiting", async () => {
    const f = fixture({ replacementRequested: () => true })
    await settle()
    const release = f.generations.awaitAnswer("interrupt")
    try {
      f.latest().wedge(31_000)
      f.latest().wedge(32_000)
      await settle()
      expect(f.latest().ends()).toEqual([{ cause: "stopped answering, so Flywheel ended it", detail: { silentMs: 31_000, missedPeriods: 30, waitedBy: ["interrupt", "replacement"] } }])
      expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
    } finally {
      release()
    }
  })

  test("a continuation waits on every generation that serves until it releases its wait", async () => {
    const f = fixture({ readyAtOnce: false })
    await settle()
    const release = f.generations.awaitAnswer("continuation")
    const serving = f.generations.serving("person")
    try {
      f.latest().wedge(31_000)
      await settle()
      expect(f.latest().ends()).toEqual([{ cause: "could not start", detail: { silentMs: 31_000, missedPeriods: 30, waitedBy: ["start", "continuation"] } }])
      await f.clock.advance(1_000)
      f.latest().ready()
      expect((await serving).generation).toBe(2)
      f.latest().wedge(32_000)
      await settle()
      expect(f.latest().ends()).toEqual([{ cause: "stopped answering, so Flywheel ended it", detail: { silentMs: 32_000, missedPeriods: 30, waitedBy: ["continuation"] } }])
    } finally {
      release()
    }
    const next = f.generations.serving("person")
    await f.clock.advance(2_000)
    f.latest().ready()
    expect((await next).generation).toBe(3)
    f.latest().wedge(33_000)
    await settle()
    expect(f.latest().ends()).toEqual([])
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1", "generation.close:2", "generation.recover:2"])
  })

  test("a waiting interrupt ends the wedged generation started by a scheduled restart", async () => {
    const f = fixture()
    const first = f.latest()
    first.die("stopped by signal SIGKILL")
    await settle()
    const input = f.generations.serving("person")
    const release = f.generations.awaitAnswer("interrupt")
    try {
      await f.clock.advance(1_000)
      expect((await input).generation).toBe(2)
      first.wedge(31_000)
      expect(first.ends()).toEqual([])
      f.latest().wedge(31_000)
      await settle()
      expect(f.latest().ends()).toMatchObject([{ cause: "stopped answering, so Flywheel ended it", detail: { waitedBy: ["interrupt"] } }])
      expect(f.writes).toEqual(["generation.close:1", "generation.recover:1", "generation.close:2", "generation.recover:2"])
    } finally {
      release()
    }
  })

  test("a close waits for the stop and hands a stop that did not flush to the recovery that repairs it", async () => {
    const f = fixture({ stopResult: { settled: false, reason: "Executor did not flush gracefully: deadline exceeded" } })
    await settle()
    await f.generations.close()
    expect(f.latest().stops()).toBe(1)
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
    expect(f.errors).toEqual([`executor stop did not settle; recovery repaired its generation ${JSON.stringify({ generation: 1, reason: "Executor did not flush gracefully: deadline exceeded" })}`])
  })

  test("a wedge proof during close cannot end the executor, and recovery waits for the stop to settle", async () => {
    const stop = Promise.withResolvers<void>()
    const f = fixture({ stopAnswer: stop.promise, replacementRequested: () => true })
    await f.generations.serving("person")
    const closed = f.generations.close()
    try {
      await settle()
      expect(f.latest().stops()).toBe(1)
      f.latest().wedge(31_000)
      await settle()
      expect(f.latest().ends()).toEqual([])
      expect(f.writes).toEqual([])
    } finally {
      stop.resolve()
      await closed
    }
    expect(f.writes).toEqual(["generation.close:1", "generation.recover:1"])
  })

  test("a replacement close repairs the ended generation and retries a failed repair", async () => {
    const writes: string[] = []
    let attempts = 0
    const f = fixture({ replacementRequested: () => true, execution: async ({ kind, generation }) => {
      writes.push(`${kind}:${generation}`)
      if (kind === "generation.close" && attempts > 0) return { kind: "refused", reason: "closed-generation" }
      if (kind === "generation.recover" && ++attempts === 1) return { kind: "failed", error: new Error("disk full") }
      return { kind: "ok" }
    } })
    await f.generations.serving("person")
    await expect(f.generations.close()).rejects.toThrow("Flywheel could not restore this project's sessions.")
    await f.generations.close()
    expect(f.latest().stops()).toBe(1)
    expect(writes).toEqual(["generation.close:1", "generation.recover:1", "generation.close:1", "generation.recover:1"])
  })

  test("closing after a crash refuses input waiting out the backoff", async () => {
    const f = fixture()
    f.latest().die("stopped by signal SIGKILL")
    await settle()
    const waiting = f.generations.serving("person")
    await settle()
    expect(await f.generations.close()).toBeUndefined()
    await expect(waiting).rejects.toThrow("This project is closing.")
    expect(f.executors).toHaveLength(1)
  })
})
