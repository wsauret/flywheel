import { describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"

import { createAccountProjectRegistry, type CapacityWakeStore } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectWakes, type ProjectWakeResult } from "../../../../../../src/orchestration/app-service/account/projects/project-wakes.js"
import { ServeStartupFailure } from "../../../../../../src/protocol/runtime/serve-handshake.js"
import { ProjectFolderGoneError, type ProjectId } from "../../../../../../src/infra/projects/project-records.js"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { projectAt, accountAt, temporaryDirectories } from "../../../../../helpers/directories.js"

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

function memoryStore(initial: Awaited<ReturnType<CapacityWakeStore["capacityWakes"]>> = []): CapacityWakeStore & { readonly rows: Map<ProjectId, number> } {
  const rows = new Map(initial.map(({ project, at }) => [project, at]))
  return {
    rows,
    moduleDeadlines: () => [],
    recordModuleDeadline: async () => { throw new Error("This store only records capacity") },
    capacityWakes: async () => [...rows].map(([project, at]) => ({ project, at })),
    recordCapacityWake: async (_lane, project, at) => { if (at === null) rows.delete(project); else rows.set(project, at) },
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
      await wakes.report(projectAt("/project"), at)
      expect([...store.rows]).toEqual([[projectAt("/project"), at]])
      await wakes.report(projectAt("/gone"), at)
      await wakes.report(projectAt("/gone"), null)
      expect([...store.rows]).toEqual([[projectAt("/project"), at]])
      await expect(refusing.report(projectAt("/refused"), NOW)).rejects.toThrow("the account store is full")
      await clock.advance(60_000)
      expect(woken).toEqual(["/project"])
      wakes.rearm(projectAt("/project"))
      await clock.advance(0)
      expect(woken).toEqual(["/project", "/project"])
    } finally {
      wakes.dispose()
      refusing.dispose()
    }
  })

  test("restore overdue and future wakes, then wake again for a remaining wait without replacing the earliest stored time", async () => {
    const clock = manualClock()
    const store = memoryStore([{ project: projectAt("/overdue"), at: NOW - 1 }, { project: projectAt("/later"), at: NOW + 60_000 }])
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
      expect([...store.rows]).toEqual([[projectAt("/overdue"), NOW - 1], [projectAt("/later"), NOW + 60_000]])
    } finally {
      wakes.dispose()
    }
  })

  test.each([
    ["its folder is gone", new ProjectFolderGoneError("/gone")],
    ["the lane released it", new ServeStartupFailure("Released", { kind: "project-released" })],
  ] as const)("leave a project when %s until something wakes it, and keep its stored time", async (_reason, error) => {
    const clock = manualClock()
    const project = projectAt("/gone")
    const store = memoryStore([{ project, at: NOW }])
    store.moduleDeadlines = () => [{ project, source: "later", at: NOW + 60_000 }]
    let attempts = 0
    const wakes = createProjectWakes({ lane: "installed", store, clock, wake: async () => {
      attempts += 1
      throw error
    } })
    try {
      wakes.start()
      await clock.advance(0)
      await clock.advance(3_600_000)
      expect(attempts).toBe(1)
      expect([...store.rows]).toEqual([[projectAt("/gone"), NOW]])
      wakes.wake(projectAt("/gone"))
      await clock.advance(0)
      expect(attempts).toBe(2)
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
      lane: "installed", store: memoryStore([{ project: projectAt("/project"), at: NOW }]), clock,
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
      wakes.wake(projectAt("/project"))
      await clock.advance(199)
      expect(attempts).toEqual([NOW + 199])
      await clock.advance(1)
      expect(attempts).toEqual([NOW + 199, at])
    } finally {
      wakes.dispose()
    }
  })

  test("restores source deadlines independently of capacity and honors a stop during a wake", async () => {
    const clock = manualClock()
    const folder = directory("fw-deadlines-")
    const account = accountAt(join(folder, "account"))
    const before = createAccountProjectRegistry(account)
    const project = before.open(folder).id
    const initial = createProjectWakes({ lane: "installed", store: before, clock, wake: async () => DONE })
    const capacity = NOW + 30_000
    try {
      await initial.report(project, capacity)
      await initial.report(project, NOW + 1_000, "first")
      await initial.report(project, NOW + 2_000, "other")
    } finally {
      initial.dispose()
      await before.dispose()
    }
    const store = createAccountProjectRegistry(account)
    const first = Promise.withResolvers<ProjectWakeResult>()
    const calls: unknown[] = []
    const wakes = createProjectWakes({ lane: "installed", store, clock, wake: async (id, at, due) => {
      calls.push([id, at, due])
      return calls.length === 1 ? await first.promise : DONE
    } })
    try {
      expect(store.moduleDeadlines("dev")).toEqual([])
      expect(store.moduleDeadlines("installed").map(({ source }) => source).sort()).toEqual(["first", "other"])
      wakes.start()
      await clock.advance(1_000)
      expect(calls).toEqual([[project, capacity, true]])
      await wakes.report(project, null, "first")
      await wakes.report(project, null, "other")
      first.resolve({ ...DONE, at: capacity, next: capacity })
      await clock.advance(1_000)
      expect(calls).toHaveLength(1)
      await clock.advance(28_000)
      expect(calls.at(1)).toEqual([project, capacity, false])
      expect(store.moduleDeadlines("installed")).toEqual([])
    } finally {
      first.resolve(DONE)
      wakes.dispose()
      await clock.advance(0)
      await store.dispose()
    }
  })

  test("a new capacity report survives an older wake answer in the account store and sets the next wake time", async () => {
    const clock = manualClock()
    const folder = directory("fw-capacity-report-")
    const store = createAccountProjectRegistry(accountAt(join(folder, "account")))
    const first = Promise.withResolvers<ProjectWakeResult>()
    const woken: string[] = []
    const project = store.open(folder).id
    const wakes = createProjectWakes({
      lane: "installed", store, clock,
      wake: (woke) => {
        woken.push(woke)
        return woken.length === 1 ? first.promise : Promise.resolve(DONE)
      },
    })
    try {
      wakes.wake(project)
      await clock.advance(0)
      expect(woken).toEqual([project])
      const reportedAt = NOW + 10_000
      await wakes.report(project, reportedAt)
      first.resolve({ ...DONE, next: NOW + 1_000 })
      await clock.advance(0)
      expect(await store.capacityWakes("installed")).toEqual([{ project, at: reportedAt }])
      await clock.advance(9_999)
      expect(woken).toEqual([project])
      await clock.advance(1)
      expect(woken).toEqual([project, project])
      expect(await store.capacityWakes("installed")).toEqual([])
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
      wake: async (project) => {
        attempts += 1
        wakes.wake(project)
        throw new Error("the project could not open")
      },
    })
    try {
      wakes.wake(projectAt("/project"))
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
      wake: (project) => {
        woken.push(project)
        return woken.length === 1 ? first.promise : Promise.resolve(DONE)
      },
    })
    try {
      wakes.wake(projectAt("/first"))
      await clock.advance(0)
      wakes.wake(projectAt("/first"))
      wakes.wake(projectAt("/first"))
      wakes.wake(projectAt("/other"))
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
