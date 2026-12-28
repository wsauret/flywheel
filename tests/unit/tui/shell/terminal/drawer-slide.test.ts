import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createDrawerSlide } from "../../../../../src/tui/shell/terminal/drawer-slide.js"

const COLUMNS = 50
type Step = (deltaTime: number) => Promise<void>

/** A drawer on a clock that the test moves, with the frames that the renderer owes it. */
function drawer() {
  let clock = 0
  let step: Step | undefined
  let live = 0
  const renderer = {
    setFrameCallback: (callback: Step) => { step = callback },
    removeFrameCallback: () => { step = undefined },
    requestLive: () => { live += 1 },
    dropLive: () => { live -= 1 },
  }
  const { slide, dispose } = createRoot((disposeRoot) => ({ slide: createDrawerSlide(renderer, () => clock), dispose: disposeRoot }))
  /** Draws frames `gap` ms apart until the drawer rests, and answers what each showed. */
  const run = async (gap = 16, frames = Number.POSITIVE_INFINITY): Promise<number[]> => {
    const shown: number[] = []
    for (let draw = step; draw !== undefined && shown.length < frames; draw = step) { await draw(gap); shown.push(slide.shown()); clock += gap }
    return shown
  }
  return { ...slide, dispose, run, wait: (ms: number) => { clock += ms }, live: () => live }
}

describe("createDrawerSlide", () => {
  it("opens in 150 ms, fast at first, closes in 100 ms, fast at last, and asks for no frame at rest", async () => {
    const t = drawer()
    expect(t.live()).toBe(0)
    t.slide(COLUMNS, COLUMNS)
    expect(t.live()).toBe(1)
    const opened = await t.run()
    // The first frame already moves, so ten steps of 16 ms cover the 150 ms.
    expect(opened).toHaveLength(10)
    expect(opened[0]).toBeGreaterThan(10)
    expect(opened.at(-1)).toBe(COLUMNS)
    expect(opened).toEqual(opened.toSorted((left, right) => left - right))
    expect(t.live()).toBe(0)
    t.slide(0, COLUMNS)
    const closed = await t.run()
    expect(closed).toHaveLength(7)
    expect(closed[0]).toBeGreaterThan(COLUMNS - 5)
    expect(closed.at(-1)).toBe(0)
    expect(t.live()).toBe(0)
    t.dispose()
  })

  it("turns around where it is, in the part of the time that is left", async () => {
    const t = drawer()
    t.slide(COLUMNS, COLUMNS)
    const opening = await t.run(16, 2)
    const turnedAt = opening.at(-1) ?? 0
    t.slide(0, COLUMNS)
    expect(t.live()).toBe(1)
    const closing = await t.run()
    expect(closing[0]).toBeLessThanOrEqual(turnedAt)
    expect(closing).toEqual(closing.toSorted((left, right) => right - left))
    expect(closing.at(-1)).toBe(0)
    expect(closing.length).toBeLessThan(7)
    expect(t.live()).toBe(0)
    t.dispose()
  })

  it("takes its place at once when it is put there during a slide, as at a resize", async () => {
    const t = drawer()
    t.slide(COLUMNS, COLUMNS)
    await t.run(16, 2)
    t.put(COLUMNS)
    expect(t.shown()).toBe(COLUMNS)
    expect(t.live()).toBe(0)
    expect(await t.run()).toEqual([])
    t.dispose()
  })

  it("ends a slide with a gap of more than 80 ms in one step, and stays still for a minute after two of them", async () => {
    const t = drawer()
    t.slide(COLUMNS, COLUMNS)
    expect((await t.run(100)).at(-1)).toBe(COLUMNS)
    t.slide(0, COLUMNS)
    // A slide in time between two late ones starts the count again.
    expect((await t.run(16)).length).toBeGreaterThan(2)
    for (const to of [COLUMNS, 0]) { t.slide(to, COLUMNS); expect(await t.run(100)).toHaveLength(2) }
    t.slide(COLUMNS, COLUMNS)
    expect(t.shown()).toBe(COLUMNS)
    expect(t.live()).toBe(0)
    t.wait(60_001)
    t.slide(0, COLUMNS)
    expect(t.shown()).toBe(COLUMNS)
    expect((await t.run()).length).toBeGreaterThan(2)
    t.dispose()
  })
})
