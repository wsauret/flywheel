import { afterEach, describe, expect, test } from "bun:test"
import { createCaptureTimer, type CaptureTimer } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/files/capture-timer.js"

const timers: CaptureTimer[] = []
afterEach(() => { for (const timer of timers.splice(0)) timer.stop() })

/** Captures that end when the test says so. */
function captures(intervalMs: number) {
  const running: PromiseWithResolvers<void>[] = []
  const timer = createCaptureTimer(() => {
    const capture = Promise.withResolvers<void>()
    running.push(capture)
    return capture.promise
  }, intervalMs)
  timers.push(timer)
  const end = async (): Promise<void> => {
    running.at(-1)?.resolve()
    await pause(0)
  }
  return { timer, end, count: () => running.length }
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

describe("the times of a capture", () => {
  test("calls that end during a capture are followed by exactly one more", async () => {
    const { timer, end, count } = captures(60_000)
    timer.wrote()
    timer.wrote()
    timer.wrote()
    expect(count()).toBe(1)
    await end()
    expect(count()).toBe(2)
    await end()
    expect(count()).toBe(2)
  })

  test("while a command runs, the interval starts after the last capture ended", async () => {
    const { timer, end, count } = captures(5)
    timer.commandRuns(true)
    expect(count()).toBe(0)
    await pause(20)
    expect(count()).toBe(1)
    await end()
    await pause(20)
    expect(count()).toBe(2)
    timer.commandRuns(false)
    await end()
    await pause(20)
    expect(count()).toBe(2)
  })

  test("nothing is captured after the stop", async () => {
    const { timer, count } = captures(1)
    timer.commandRuns(true)
    timer.stop()
    timer.wrote()
    await pause(10)
    expect(count()).toBe(0)
  })
})