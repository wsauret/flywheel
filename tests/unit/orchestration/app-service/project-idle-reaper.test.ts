import { describe, expect, test } from "bun:test"

import { createProjectRuntime } from "../../../../src/orchestration/app-service/account/projects/project-runtime.js"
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
})
