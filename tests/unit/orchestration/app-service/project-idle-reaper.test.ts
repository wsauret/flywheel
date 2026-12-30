import { describe, expect, test } from "bun:test"

import { createProjectRuntime } from "../../../../src/orchestration/app-service/account/projects/project-runtime.js"
import { onFakeClock } from "../../../helpers/fake-clock.js"
import type { ReplacementBlocker } from "../../../../src/orchestration/app-service/executor/replacement-blockers.js"

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("ProjectRuntime idle ownership", () => {
  test("a clientless project starts its idle check, defers close for a new hold and refuses holds during disposal", async () => {
    const checking = Promise.withResolvers<void>()
    const checked = Promise.withResolvers<readonly ReplacementBlocker[]>()
    let closes = 0
    const runtime = createProjectRuntime({
      projectRoot: "/project",
      idleGraceMs: 5,
      blockers: () => { checking.resolve(); return checked.promise },
      onIdle: async () => { closes += 1 },
      closeEndpoint: async () => {},
      closeTransports: async () => {},
      runShutdownBarrier: async () => {},
    })
    await checking.promise
    const release = runtime.holdIfOpen()
    runtime.holdIfOpen()?.()
    checked.resolve([])
    await tick(10)
    expect(closes).toBe(0)
    expect(runtime.held()).toBe(true)
    release?.()
    await tick(10)
    expect(closes).toBe(1)

    const disposal = runtime.dispose()
    expect(runtime.holdIfOpen()).toBeUndefined()
    expect(runtime.held()).toBe(false)
    await disposal
  })

  test("an old idle answer cannot close a returned project and running work defers only the expired deadline", async () => {
    await onFakeClock(async () => {
      const checking = Promise.withResolvers<void>()
      const old = Promise.withResolvers<readonly ReplacementBlocker[]>()
      const closed = Promise.withResolvers<number>()
      const checks: number[] = []
      const runtime = createProjectRuntime({
        projectRoot: "/project", idleGraceMs: 5,
        blockers: async () => {
          checks.push(Date.now())
          if (checks.length === 1) { checking.resolve(); return old.promise }
          return checks.length === 2 ? [{ projectRoot: "/project", projectLabel: "project", reason: "turn" }] : []
        },
        onIdle: async () => { closed.resolve(Date.now()) },
        closeEndpoint: async () => {}, closeTransports: async () => {}, runShutdownBarrier: async () => {},
      })
      try {
        await checking.promise
        const leave = runtime.holdClient()
        const until = Date.now() + 1_200_000
        runtime.expectReturn(until)
        leave()
        old.resolve([])
        expect(await closed.promise).toBe(until + 5)
        expect(checks.slice(1)).toEqual([until, until + 5])
      } finally { await runtime.dispose() }
    })
  })

  test("a client that leaves while the service holds the project for its return leaves it held and unattended at once", async () => {
    let closes = 0
    const runtime = createProjectRuntime({
      projectRoot: "/project",
      idleGraceMs: 5,
      blockers: async () => [],
      onIdle: async () => { closes += 1 },
      closeEndpoint: async () => {},
      closeTransports: async () => {},
      runShutdownBarrier: async () => {},
    })
    const changes: boolean[] = []
    const stopWatching = runtime.watchAttended(() => { changes.push(runtime.attended()) })
    const leave = runtime.holdClient()
    // A second client that came and went changes nothing.
    const leaveSecond = runtime.holdClient()
    leaveSecond()
    leaveSecond()
    expect(changes).toEqual([true])

    const endGrace = runtime.holdIfOpen()
    leave()
    expect(changes).toEqual([true, false])
    expect(runtime.held()).toBe(true)
    await tick(10)
    expect(closes).toBe(0)

    endGrace?.()
    expect(runtime.held()).toBe(false)
    expect(changes).toHaveLength(2)
    await tick(10)
    expect(closes).toBe(1)
    stopWatching()
    runtime.holdClient()()
    expect(changes).toHaveLength(2)
    await runtime.dispose()
  })
})
