import { afterEach, describe, expect, it } from "bun:test"
import { createSuspendedTime, type SuspendedTime } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/suspended-time.js"

describe("the time that a cloud machine was suspended", () => {
  let suspended: SuspendedTime | undefined
  afterEach(() => { suspended?.stop() })

  it("does not count toward a command that ran through it, and only its own part counts for each", () => {
    let nowMs = 1_000
    suspended = createSuspendedTime(() => nowMs)
    const before = suspended.ofCommand()
    for (nowMs = 2_000; nowMs <= 5_000; nowMs += 1_000) suspended.observe()
    nowMs = 605_000
    suspended.observe()
    const after = suspended.ofCommand()
    expect(before.heldMs()).toBeGreaterThanOrEqual(599_000)
    expect(after.heldMs()).toBe(0)
    nowMs = 606_000
    suspended.observe()
    expect(before.heldMs()).toBeLessThanOrEqual(600_000)
  })

  it("takes a slow event loop for running time", () => {
    let nowMs = 0
    suspended = createSuspendedTime(() => nowMs)
    const command = suspended.ofCommand()
    nowMs = 4_000
    suspended.observe()
    expect(command.heldMs()).toBe(0)
  })
})
