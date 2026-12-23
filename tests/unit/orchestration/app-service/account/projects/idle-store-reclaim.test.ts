import { describe, expect, test } from "bun:test"
import { AUTOMATIC_CONVERSION_QUIET_MS, createIdleStoreReclaim, IDLE_RECLAIM_DELETION_SETTLE_MS, IDLE_RECLAIM_INTERVAL_MS, IDLE_RECLAIM_RECHECK_MS } from "../../../../../../src/orchestration/app-service/account/projects/idle-store-reclaim.js"
import type { ReplacementBlocker } from "../../../../../../src/orchestration/app-service/executor/replacement-blockers.js"

const TURN: ReplacementBlocker = { projectRoot: "/work/alpha", projectLabel: "alpha", reason: "turn", sessionId: "s1" }
const CALL: ReplacementBlocker = { projectRoot: "/work/alpha", projectLabel: "alpha", reason: "call" }
const OPENING: ReplacementBlocker = { projectRoot: "/work/alpha", projectLabel: "alpha", reason: "opening" }

/** An idle reclaim whose runs, blockers, clock, and client actions the case
 *  controls. The project opened at the first tick of the clock. */
function scheduler(options: { readonly converts?: boolean } = {}) {
  let blockers: readonly ReplacementBlocker[] = []
  let conversionOffers = 0
  let now = 1_000
  let lastClientAction = now
  const runs: { withdrawn: number; end: (finished?: boolean) => void }[] = []
  let blockerReads = 0
  // The one timer the owner keeps armed, which the case fires.
  let timer: { readonly fire: () => void; readonly delayMs: number } | undefined
  const reclaim = createIdleStoreReclaim({
    blockers: async () => { blockerReads++; return blockers },
    lastClientAction: () => lastClientAction,
    convert: () => { conversionOffers++; return options.converts ?? false },
    now: () => now,
    setTimer: (fire, delayMs) => {
      const armed = { fire, delayMs }
      timer = armed
      return () => { if (timer === armed) timer = undefined }
    },
    start: () => {
      const ended = Promise.withResolvers<boolean>()
      const run = { withdrawn: 0, end: (finished = true) => ended.resolve(finished) }
      runs.push(run)
      return { settled: ended.promise, withdraw: async () => { run.withdrawn++; ended.resolve(false) } }
    },
  })
  const settle = () => Bun.sleep(1)
  return {
    reclaim, runs, settle,
    blockerReads: () => blockerReads,
    conversionOffers: () => conversionOffers,
    timer: () => timer,
    /** Asks for a check and lets it answer. */
    check: async () => {
      reclaim.check()
      await settle()
    },
    /** Ends the newest run, by default with all its work done. */
    end: async (finished?: boolean) => {
      runs.at(-1)?.end(finished)
      await settle()
    },
    /** Moves the clock to the armed timer and fires it. */
    fire: async () => {
      const armed = timer
      if (!armed) throw new Error("no check is armed")
      timer = undefined
      now += armed.delayMs
      armed.fire()
      await settle()
    },
    work: (next: readonly ReplacementBlocker[]) => { blockers = next },
    act: () => { lastClientAction = now },
    advance: (ms: number) => { now += ms },
  }
}

describe("idle store reclaim", () => {
  test("starts a run only when idle, withdraws it when work starts, waits an interval before the next, and withdraws the running one on disposal", async () => {
    const idle = scheduler()
    idle.work([TURN])
    await idle.check()
    expect(idle.runs).toHaveLength(0)

    idle.work([])
    await idle.check()
    expect(idle.runs).toHaveLength(1)

    idle.work([TURN])
    await idle.check()
    expect(idle.runs[0]?.withdrawn).toBe(1)

    idle.work([])
    await idle.check()
    expect(idle.runs).toHaveLength(1)

    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    idle.reclaim.check()
    await idle.check()
    expect(idle.runs).toHaveLength(2)

    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    await idle.check()
    expect(idle.runs).toHaveLength(2)

    await idle.reclaim.dispose()
    expect(idle.runs[1]?.withdrawn).toBe(1)
    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    await idle.check()
    expect(idle.runs).toHaveLength(2)
  })

  test("a check that finds the executor still opening looks again by itself, and the run starts once the project is idle", async () => {
    // Startup maintenance settles before the executor generation is ready,
    // so the one check that settling asks for finds the project opening.
    const idle = scheduler()
    idle.work([OPENING])
    await idle.check()
    expect(idle.runs).toHaveLength(0)
    expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_RECHECK_MS)

    // The executor is ready and no turn runs; nobody calls check().
    idle.work([])
    await idle.fire()
    expect(idle.runs).toHaveLength(1)

    // While the run runs nothing is armed. After it and the one offer of a
    // conversion, the next check is armed at the interval since the run's
    // start, and each armed check reads the blockers once.
    expect(idle.timer()).toBeUndefined()
    await idle.end()
    await idle.fire()
    expect(idle.conversionOffers()).toBe(1)
    expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_INTERVAL_MS - (AUTOMATIC_CONVERSION_QUIET_MS - IDLE_RECLAIM_RECHECK_MS))
    const reads = idle.blockerReads()
    await idle.fire()
    expect(idle.blockerReads()).toBe(reads + 1)
    expect(idle.runs).toHaveLength(2)

    await idle.reclaim.dispose()
    expect(idle.timer()).toBeUndefined()
  })

  test("a stored fact withdraws the run when work started, and costs nothing while no run runs", async () => {
    const idle = scheduler()
    idle.reclaim.factsStored()
    await idle.settle()
    expect(idle.blockerReads()).toBe(0)

    await idle.check()
    idle.reclaim.factsStored()
    await idle.settle()
    // The run's own writes store nothing, but another write can land while the project stays idle.
    expect(idle.runs[0]?.withdrawn).toBe(0)
    idle.work([TURN])
    idle.reclaim.factsStored()
    await idle.settle()
    expect(idle.runs[0]?.withdrawn).toBe(1)
  })
})

describe("a stored deletion", () => {
  test("makes one run due once a burst of deletions settles, long before the interval ends", async () => {
    const idle = scheduler()
    await idle.check()
    await idle.end()

    for (let deletion = 0; deletion < 5; deletion++) {
      idle.advance(IDLE_RECLAIM_DELETION_SETTLE_MS - 1)
      idle.reclaim.deletionStored()
      expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_DELETION_SETTLE_MS)
    }
    expect(idle.runs).toHaveLength(1)
    await idle.fire()
    expect(idle.runs).toHaveLength(2)
    await idle.end()
    await idle.fire()
    expect(idle.runs).toHaveLength(2)
  })

  test("waits while work runs, and a deletion whose own call is all that blocks is looked at again when it settles", async () => {
    const idle = scheduler()
    await idle.check()
    await idle.end()

    idle.work([CALL])
    idle.reclaim.check()
    idle.reclaim.deletionStored()
    await idle.settle()
    expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_DELETION_SETTLE_MS)

    idle.work([TURN])
    await idle.fire()
    expect(idle.runs).toHaveLength(1)
    expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_RECHECK_MS)
    idle.work([])
    await idle.fire()
    expect(idle.runs).toHaveLength(2)
  })

  test("during a run asks for one more after it, and a run it asked for that work cut is due again at the next idle check", async () => {
    const idle = scheduler()
    await idle.check()
    idle.reclaim.deletionStored()
    expect(idle.timer()).toBeUndefined()
    await idle.end()
    await idle.fire()
    expect(idle.runs).toHaveLength(2)

    idle.work([TURN])
    await idle.check()
    expect(idle.runs[1]?.withdrawn).toBe(1)
    await idle.fire()
    expect(idle.runs).toHaveLength(2)
    idle.work([])
    await idle.check()
    expect(idle.runs).toHaveLength(3)
  })

  test("that cuts the run of an earlier deletion keeps its own settle time, and one run then covers both", async () => {
    const idle = scheduler()
    await idle.check()
    await idle.end()
    idle.reclaim.deletionStored()
    await idle.fire()
    expect(idle.runs).toHaveLength(2)

    // The deleting call is still open when its marker is stored.
    idle.work([CALL])
    idle.reclaim.factsStored()
    idle.reclaim.deletionStored()
    await idle.settle()
    expect(idle.runs[1]?.withdrawn).toBe(1)
    expect(idle.timer()?.delayMs).toBe(IDLE_RECLAIM_DELETION_SETTLE_MS)

    idle.work([])
    await idle.fire()
    expect(idle.runs).toHaveLength(3)
  })
})

describe("the automatic conversion", () => {
  test("is offered once, after a finished run, when the project is idle and no client asked for an action for ten minutes, and ends the checks when it starts", async () => {
    const idle = scheduler({ converts: true })
    idle.advance(AUTOMATIC_CONVERSION_QUIET_MS)
    await idle.check()
    expect(idle.runs).toHaveLength(1)
    expect(idle.conversionOffers()).toBe(0)

    // A person acted while the run ran, and again just before the time was up.
    idle.act()
    await idle.end()
    expect(idle.timer()?.delayMs).toBe(AUTOMATIC_CONVERSION_QUIET_MS)
    idle.advance(AUTOMATIC_CONVERSION_QUIET_MS - 1)
    await idle.check()
    expect(idle.conversionOffers()).toBe(0)
    idle.act()
    idle.advance(1)
    await idle.check()
    expect(idle.conversionOffers()).toBe(0)

    // Quiet long enough, but work runs.
    idle.advance(AUTOMATIC_CONVERSION_QUIET_MS)
    idle.work([TURN])
    await idle.check()
    expect(idle.conversionOffers()).toBe(0)

    idle.work([])
    await idle.fire()
    expect(idle.conversionOffers()).toBe(1)
    expect(idle.timer()).toBeUndefined()
    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    idle.reclaim.deletionStored()
    await idle.check()
    expect(idle.conversionOffers()).toBe(1)
    expect(idle.runs).toHaveLength(1)
  })

  test("waits for a run that did all its work, and one that starts nothing is not offered again", async () => {
    const idle = scheduler()
    await idle.check()
    await idle.end(false)
    idle.advance(AUTOMATIC_CONVERSION_QUIET_MS)
    await idle.check()
    expect(idle.conversionOffers()).toBe(0)

    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    await idle.check()
    await idle.end()
    await idle.check()
    expect(idle.conversionOffers()).toBe(1)
    idle.advance(IDLE_RECLAIM_INTERVAL_MS)
    await idle.check()
    await idle.end()
    await idle.check()
    expect(idle.runs).toHaveLength(3)
    expect(idle.conversionOffers()).toBe(1)
  })
})
