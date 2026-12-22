import { describe, expect, spyOn, test } from "bun:test"

import { createAccountProjectRegistry, type CapacityWakeStore } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectWakes, type ProjectWakeResult } from "../../../../../../src/orchestration/app-service/account/projects/project-wakes.js"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const NOW = Date.parse("2026-10-28T02:00:00.000Z")
/** A wake that continued every due wait and left none for later. */
const DONE = { owed: false, at: null, next: null } as const
const directory = temporaryDirectories()

/** A wall clock that a test moves by hand: a sleep resolves once the clock
 *  passes its end, or at once when its signal aborts. */
function manualClock() {
  let now = NOW
  const sleepers = new Set<{ readonly until: number; readonly resolve: () => void }>()
  const wakeDue = () => { for (const sleeper of sleepers) if (sleeper.until <= now) { sleepers.delete(sleeper); sleeper.resolve() } }
  return {
    now: () => now,
    sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
      const sleeper = { until: now + ms, resolve }
      sleepers.add(sleeper)
      signal.addEventListener("abort", () => { sleepers.delete(sleeper); resolve() }, { once: true })
    }),
    advance: async (ms: number) => {
      now += ms
      wakeDue()
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    },
  }
}

function memoryStore(initial: ReturnType<CapacityWakeStore["capacityWakes"]> = []): CapacityWakeStore & { readonly rows: Map<string, number> } {
  const rows = new Map(initial.map(({ projectRoot, at }) => [projectRoot, at]))
  return {
    rows,
    capacityWakes: () => [...rows].map(([projectRoot, at]) => ({ projectRoot, at })),
    recordCapacityWake: async (_lane, projectRoot, at) => { if (at === null) rows.delete(projectRoot); else rows.set(projectRoot, at) },
  }
}

describe("the account's project wakes", () => {
  test("hold each reported time in the store before the report resolves, refuse a time the store refused, retire a project that reports none, and wake again at once after the executor that held the waits ended", async () => {
    const clock = manualClock()
    const store = memoryStore()
    const woken: string[] = []
    const at = NOW + 60_000
    const wakes = createProjectWakes({ lane: "installed", store, wake: async (root) => { woken.push(root); return { ...DONE, at } }, clock })
    const refusing = createProjectWakes({ lane: "installed", clock, wake: async (root) => { woken.push(root); return DONE }, store: { ...store, recordCapacityWake: async () => { throw new Error("the account store is full") } } })
    try {
      await wakes.report("/project", at)
      expect([...store.rows]).toEqual([["/project", at]])
      await wakes.report("/gone", at)
      await wakes.report("/gone", null)
      expect([...store.rows]).toEqual([["/project", at]])
      await expect(refusing.report("/refused", NOW)).rejects.toThrow("the account store is full")
      await clock.advance(60_000)
      expect(woken).toEqual(["/project"])
      wakes.rearm("/project")
      await clock.advance(0)
      expect(woken).toEqual(["/project", "/project"])
    } finally {
      wakes.dispose()
      refusing.dispose()
    }
  })

  test("restore overdue and future wakes, then wake again for a remaining wait without replacing the earliest stored time", async () => {
    const clock = manualClock()
    const store = memoryStore([{ projectRoot: "/overdue", at: NOW - 1 }, { projectRoot: "/later", at: NOW + 60_000 }])
    const woken: string[] = []
    const wakes = createProjectWakes({
      lane: "installed", store, clock,
      wake: async (root) => {
        woken.push(root)
        if (root === "/overdue") return { ...DONE, at: NOW - 1 }
        return { ...DONE, at: NOW + 60_000, next: woken.length === 2 ? NOW + 120_000 : null }
      },
    })
    try {
      wakes.start()
      await clock.advance(0)
      expect(woken).toEqual(["/overdue"])
      await clock.advance(60_000)
      expect(woken).toEqual(["/overdue", "/later"])
      await clock.advance(59_999)
      expect(woken).toEqual(["/overdue", "/later"])
      await clock.advance(1)
      expect(woken).toEqual(["/overdue", "/later", "/later"])
      expect([...store.rows]).toEqual([["/overdue", NOW - 1], ["/later", NOW + 60_000]])
    } finally {
      wakes.dispose()
    }
  })

  test("try a wake again on the backoff while it fails or leaves a wait owed, and record it fired once", async () => {
    const clock = manualClock()
    let fired = 0
    using _record = spyOn(DebugLog, "record").mockImplementation(({ type, payload }) => {
      if (type === "agent.capacity_wait" && Object.entries(payload ?? {}).some(([key, value]) => key === "event" && value === "fired")) fired += 1
    })
    let attempts = 0
    const wakes = createProjectWakes({
      lane: "installed", store: memoryStore([{ projectRoot: "/project", at: NOW }]), clock,
      wake: async () => {
        attempts += 1
        if (attempts === 1) throw new Error("the project could not open")
        return { ...DONE, owed: attempts <= 2 }
      },
    })
    try {
      wakes.start()
      await clock.advance(0)
      expect(attempts).toBe(1)
      await clock.advance(999)
      expect(attempts).toBe(1)
      await clock.advance(1)
      expect(attempts).toBe(2)
      await clock.advance(1_999)
      expect(attempts).toBe(2)
      await clock.advance(1)
      expect(attempts).toBe(3)
      await clock.advance(60_000)
      expect(attempts).toBe(3)
      expect(fired).toBe(1)
    } finally {
      wakes.dispose()
    }
  })

  test("a capacity deadline fires before the retry of unrelated saved work", async () => {
    const clock = manualClock()
    const at = NOW + 200
    const attempts: number[] = []
    const wakes = createProjectWakes({
      lane: "installed", store: memoryStore(), clock,
      wake: async () => {
        attempts.push(clock.now())
        return attempts.length === 1 ? { owed: true, at, next: at } : DONE
      },
    })
    try {
      wakes.wake("/project")
      await clock.advance(199)
      expect(attempts).toEqual([NOW + 199])
      await clock.advance(1)
      expect(attempts).toEqual([NOW + 199, at])
    } finally {
      wakes.dispose()
    }
  })

  test("a new capacity report survives an older wake answer in the account store and sets the next wake time", async () => {
    const clock = manualClock()
    const store = createAccountProjectRegistry({ userDataRoot: directory("fw-capacity-report-") })
    const first = Promise.withResolvers<ProjectWakeResult>()
    const woken: string[] = []
    const root = "/project"
    const wakes = createProjectWakes({
      lane: "installed", store, clock,
      wake: (projectRoot) => {
        woken.push(projectRoot)
        return woken.length === 1 ? first.promise : Promise.resolve(DONE)
      },
    })
    try {
      wakes.wake(root)
      await clock.advance(0)
      expect(woken).toEqual([root])
      const reportedAt = NOW + 10_000
      await wakes.report(root, reportedAt)
      first.resolve({ ...DONE, next: NOW + 1_000 })
      await clock.advance(0)
      expect(store.capacityWakes("installed")).toEqual([{ projectRoot: root, at: reportedAt }])
      await clock.advance(9_999)
      expect(woken).toEqual([root])
      await clock.advance(1)
      expect(woken).toEqual([root, root])
      expect(store.capacityWakes("installed")).toEqual([])
    } finally {
      wakes.dispose()
      first.resolve(DONE)
      await clock.advance(0)
      await store.dispose()
    }
  })

  test("a request during a wake that fails waits for the backoff, so a project whose failed open asks for itself again never opens in a tight loop", async () => {
    const clock = manualClock()
    let attempts = 0
    const wakes = createProjectWakes({
      lane: "installed", store: memoryStore(), clock,
      wake: async (projectRoot) => {
        attempts += 1
        wakes.wake(projectRoot)
        throw new Error("the project could not open")
      },
    })
    try {
      wakes.wake("/project")
      await clock.advance(0)
      expect(attempts).toBe(1)
      await clock.advance(999)
      expect(attempts).toBe(1)
      await clock.advance(1)
      expect(attempts).toBe(2)
    } finally {
      wakes.dispose()
    }
  })

  test("requests during a wake coalesce into one later attempt without delaying a different project", async () => {
    const clock = manualClock()
    const first = Promise.withResolvers<ProjectWakeResult>()
    const woken: string[] = []
    const wakes = createProjectWakes({
      lane: "installed", store: memoryStore(), clock,
      wake: (projectRoot) => {
        woken.push(projectRoot)
        return woken.length === 1 ? first.promise : Promise.resolve(DONE)
      },
    })
    try {
      wakes.wake("/first")
      await clock.advance(0)
      wakes.wake("/first")
      wakes.wake("/first")
      wakes.wake("/other")
      await clock.advance(0)
      expect(woken).toEqual(["/first", "/other"])
      first.resolve(DONE)
      await clock.advance(0)
      expect(woken).toEqual(["/first", "/other", "/first"])
    } finally {
      wakes.dispose()
      first.resolve(DONE)
    }
  })
})
