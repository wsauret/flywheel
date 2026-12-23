import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { dismissFirstRunModals, submitDraftAfterDeferredModals } from "../../release/scenarios/scenario-context"

const AUTH_LIST = "Settings › Auth\nenter connect\n← back  esc close"
const sleep = spyOn(Bun, "sleep")

afterAll(() => sleep.mockRestore())

afterEach(() => {
  sleep.mockReset()
})

describe("release benchmark startup settlement", () => {
  test("leaves the candidate Auth list alone for the quiet window", async () => {
    sleep.mockResolvedValue(undefined)
    const keys: string[] = []
    await dismissFirstRunModals({
      capture: () => AUTH_LIST,
      sendKeys: (...sent) => { keys.push(...sent) },
    }, "candidate")
    expect(keys).toEqual([])
    expect(sleep.mock.calls).toEqual([[500], [500], [500]])
  })

  test.each([
    "Settings › Auth\nAllow paid API usage?\nenter confirm\n← back  esc close",
    "Settings › Models\nenter connect\n← back  esc close",
    "Settings › Auth\nSign in to continue\n← back  esc close",
  ])("does not dismiss another Settings or paid-use page: %s", async (pane) => {
    sleep.mockResolvedValue(undefined)
    const keys: string[] = []
    await dismissFirstRunModals({
      capture: () => pane,
      sendKeys: (...sent) => { keys.push(...sent) },
    }, "baseline")
    expect(keys).toEqual([])
    expect(sleep).toHaveBeenCalledTimes(3)
  })

  test("restarts the existing quiet window after Auth and Usage recovery", async () => {
    sleep.mockResolvedValue(undefined)
    const panes = ["", "", AUTH_LIST, "", "", "Usage", "", "", "", ""]
    const keys: string[] = []
    let captures = 0
    await dismissFirstRunModals({
      capture: () => panes[captures++] ?? "",
      sendKeys: (...sent) => { keys.push(...sent) },
    }, "baseline")
    expect(keys).toEqual(["Escape", "Escape"])
    expect(captures).toBe(10)
    expect(sleep.mock.calls).toEqual(Array.from({ length: 9 }, (): [number] => [500]))
  })

  test("closes the baseline Auth list before submitting the visible draft", async () => {
    sleep.mockResolvedValue(undefined)
    const panes = [`${AUTH_LIST}\n> benchmark draft`, "> benchmark draft", ""]
    const keys: string[] = []
    let captures = 0
    await submitDraftAfterDeferredModals({
      capture: () => panes[captures++] ?? "",
      sendKeys: (...sent) => { keys.push(...sent) },
    }, "benchmark draft", "baseline")
    expect(keys).toEqual(["Escape", "Enter"])
    expect(captures).toBe(3)
    expect(sleep.mock.calls).toEqual([[50], [50]])
  })
})
