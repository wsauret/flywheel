import { describe, expect, test } from "bun:test"

import {
  DeadlineExceeded,
  withDeadline,
} from "../../../../src/infra/timing/with-deadline.js"

describe("withDeadline", () => {
  test("returns the inner value and clears the timer when the operation wins", async () => {
    let cleared = false
    const setTimer = () => () => { cleared = true }
    expect(await withDeadline(Promise.resolve("done"), 5, { setTimer })).toBe("done")
    expect(cleared).toBe(true)
  })

  test("rejects at the deadline and cleans up only once despite a late failure", async () => {
    const inner = Promise.withResolvers<string>()
    let cleanups = 0
    const raced = withDeadline(inner.promise, 5, {
      setTimer: (fire) => {
        fire()
        return () => { cleanups += 1 }
      },
    })
    await expect(raced).rejects.toBeInstanceOf(DeadlineExceeded)
    expect(cleanups).toBe(1)
    inner.reject(new Error("late"))
    await Promise.resolve()
    expect(cleanups).toBe(1)
  })
})
