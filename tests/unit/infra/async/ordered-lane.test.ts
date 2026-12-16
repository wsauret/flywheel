import { describe, expect, mock, test } from "bun:test"
import { createOrderedLane } from "../../../../src/infra/async/ordered-lane.js"
import { createBackgroundLane } from "../../../../src/infra/diagnostics/operation-log.js"

describe("createOrderedLane", () => {
  test("runs queued tasks in order after failure and signals idle only after the last rejection", async () => {
    const observed: string[] = []
    const lane = createOrderedLane(() => { observed.push("idle") })
    const gate = Promise.withResolvers<void>()
    const first = lane.run(async () => { observed.push("first start"); await gate.promise; observed.push("first end"); throw new Error("first failed") })
    const second = lane.run(() => { observed.push("second"); return "second" })
    const last = lane.run(() => { observed.push("last"); throw new Error("last failed") })
    gate.resolve()

    await expect(first).rejects.toThrow("first failed")
    expect(await second).toBe("second")
    await expect(last).rejects.toThrow("last failed")
    await lane.settled()
    expect(observed).toEqual(["first start", "first end", "second", "last", "idle"])
  })
})

describe("createBackgroundLane", () => {
  test("records a failed background task with its label and keeps the lane open", async () => {
    const log = { debug: mock(() => {}), info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) }
    const lane = createBackgroundLane(log, "test-lane")
    lane.runInBackground("step", () => Promise.reject(new Error("step failed")))
    const after = lane.run(() => "after")

    expect(await after).toBe("after")
    await lane.settled()
    expect(log.warn).toHaveBeenCalledWith("test-lane step failed", expect.objectContaining({ error: "step failed" }))
  })
})
