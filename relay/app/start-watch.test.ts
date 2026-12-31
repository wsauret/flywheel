import { expect, test } from "bun:test"

import { CLIENT_FILE_SILENCE_MS, createStartWatch, DRAW_SILENCE_MS, NETWORK_SILENCE_MS, PAGE_SCRIPT_MS, STORAGE_SILENCE_MS } from "./start-watch.js"

/** A page load under a clock that the test moves. `kept` is the tab's
 *  storage, which outlives a load. */
function load(kept = new Map<string, string>(), options: { readonly inFront?: boolean; readonly storage?: false } = {}) {
  let time = 0
  let timers: { readonly at: number; readonly run: () => void }[] = []
  const reloads: number[] = []
  const shown: string[] = []
  const steps: string[] = []
  const page = { inFront: options.inFront ?? true, online: true, reloads, shown, steps, removed: 0 }
  const refuse = () => { throw new Error("storage is refused") }
  const watch = createStartWatch({
    storage: options.storage === false
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => { kept.set(key, value) }, removeItem: (key) => { kept.delete(key) } },
    now: () => time,
    after: (ms, run) => {
      const timer = { at: time + ms, run }
      timers.push(timer)
      return () => { timers = timers.filter((other) => other !== timer) }
    },
    inFront: () => page.inFront,
    show: (state, step) => { page.shown.push(state); page.steps.push(step) },
    remove: () => { page.removed += 1 },
    reachable: async () => { if (!page.online) throw new Error("offline") },
    reload: () => { page.reloads.push(time) },
  })
  /** Moves the clock, running each timer on time. */
  const pass = async (ms: number) => {
    const end = time + ms
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      time = next.at
      timers = timers.filter((other) => other !== next)
      next.run()
      await answered()
    }
    time = end
  }
  /** A suspended page: the clock moves and no timer runs. */
  const suspend = (ms: number) => { time += ms }
  return { watch, page, kept, pass, suspend }
}

/** Lets the page's host answer. */
const answered = () => new Promise((resolve) => { setTimeout(resolve, 0) })

test("each step that stays silent for its limit shows the trouble and loads the page again", async () => {
  for (const [limit, step] of [[PAGE_SCRIPT_MS, "script"], [STORAGE_SILENCE_MS, "storage"], [NETWORK_SILENCE_MS, "network"], [CLIENT_FILE_SILENCE_MS, "network"], [DRAW_SILENCE_MS, "draw"]] as const) {
    const { watch, page, pass } = load()
    if (limit !== PAGE_SCRIPT_MS) watch.expect(limit, step)
    await pass(limit - 1)
    expect(page.shown).toEqual(["opening"])
    await pass(1)
    expect(page.shown).toEqual(["opening", "failed"])
    expect(page.reloads).toEqual([])
    await pass(2_000)
    expect(page.reloads).toEqual([limit + 2_000])
  }
})

test("a slow download never stalls while bytes arrive, and one that resumes takes its try up again", async () => {
  const { watch, page, pass } = load()
  for (let chunk = 0; chunk < 50; chunk += 1) {
    watch.expect(NETWORK_SILENCE_MS, "network")
    await pass(NETWORK_SILENCE_MS - 1)
  }
  expect(page.shown).toEqual(["opening"])
  await pass(1)
  expect(page.shown.at(-1)).toBe("failed")
  watch.expect(NETWORK_SILENCE_MS, "network")
  await pass(NETWORK_SILENCE_MS - 1)
  expect(page.shown.at(-1)).toBe("retrying")
  expect(page.reloads).toEqual([])
})

test("the wait between tries grows across loads to a minute, and a start that draws ends the count", async () => {
  const kept = new Map<string, string>()
  const waits: number[] = []
  for (let tries = 0; tries < 8; tries += 1) {
    const { watch, page, pass } = load(kept)
    expect(page.shown).toEqual([tries === 0 ? "opening" : "retrying"])
    watch.fail()
    while (page.reloads.length === 0) await pass(1_000)
    waits.push(page.reloads[0]!)
  }
  expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000])
  load(kept).watch.finish()
  expect(load(kept).page.shown).toEqual(["opening"])
})

test("where storage is refused, so that the wait cannot grow, each wait is the longest", async () => {
  const { watch, page, pass } = load(undefined, { storage: false })
  watch.fail()
  await pass(60_000)
  expect(page.reloads).toEqual([60_000])
})

test("no try starts while the page is hidden, and one starts at once when it comes back", async () => {
  // It failed in front and then left.
  const left = load()
  left.watch.fail()
  left.page.inFront = false
  left.watch.leftFront()
  await left.pass(600_000)
  expect(left.page.reloads).toEqual([])
  left.page.inFront = true
  left.watch.cameToFront()
  await answered()
  expect(left.page.reloads).toEqual([600_000])

  // It failed while hidden.
  const hidden = load(undefined, { inFront: false })
  await hidden.pass(600_000)
  expect(hidden.page.reloads).toEqual([])
  hidden.page.inFront = true
  hidden.watch.cameToFront()
  await answered()
  expect(hidden.page.reloads).toEqual([600_000])
})

test("a page that leaves the front while its host is asked does not load again until it comes back", async () => {
  const { watch, page } = load()
  watch.retry()
  page.inFront = false
  watch.leftFront()
  await answered()
  expect(page.reloads).toEqual([])
  page.inFront = true
  watch.cameToFront()
  await answered()
  expect(page.reloads).toEqual([0])
})

test("a page suspended in a step tries again on its return only when the step had time to stall", async () => {
  const { watch, page, suspend } = load()
  watch.expect(NETWORK_SILENCE_MS, "network")
  suspend(NETWORK_SILENCE_MS - 1)
  watch.cameToFront()
  await answered()
  expect(page.reloads).toEqual([])
  suspend(1)
  watch.cameToFront()
  await answered()
  expect(page.reloads).toEqual([NETWORK_SILENCE_MS])
})

test("a page whose host does not answer stays as it is and asks again", async () => {
  const { watch, page, pass } = load()
  page.online = false
  watch.fail()
  await pass(2_000)
  expect(page.reloads).toEqual([])
  expect(page.shown).toEqual(["opening", "failed", "retrying", "failed"])
  page.online = true
  await pass(4_000)
  expect(page.reloads).toEqual([6_000])
})

test("a try that was given up can start no further step, so nothing of it draws beside the next one", async () => {
  const { watch, page, pass } = load()
  watch.fail()
  // Until the next try starts, a step that was only slow may go on.
  expect(() => watch.expect(DRAW_SILENCE_MS, "draw")).not.toThrow()
  await pass(DRAW_SILENCE_MS + 4_000)
  expect(page.reloads).toHaveLength(1)
  expect(watch.signal.aborted).toBe(true)
  expect(() => watch.expect(DRAW_SILENCE_MS, "draw")).toThrow()
})

test("once something is drawn, the page never loads again, whatever fails or however often it returns", async () => {
  const { watch, page, pass } = load()
  watch.fail()
  watch.retry()
  watch.finish()
  await answered()
  watch.fail()
  watch.cameToFront()
  await pass(600_000)
  expect(page.reloads).toEqual([])
  expect(page.removed).toBe(1)
  expect(() => watch.expect(DRAW_SILENCE_MS, "draw")).toThrow()
  await watch.drawn
})

test("a stalled step keeps its name in the failed and waiting states, and a moving step updates it", async () => {
  for (const [limit, step] of [[PAGE_SCRIPT_MS, "script"], [STORAGE_SILENCE_MS, "storage"], [NETWORK_SILENCE_MS, "network"], [DRAW_SILENCE_MS, "draw"]] as const) {
    const { watch, page, pass } = load()
    expect(page.shown).toEqual(["opening"])
    if (step !== "script") watch.expect(limit, step)
    await pass(limit - 1)
    expect(page.shown).toEqual(["opening"])

    await pass(1)
    const stalledAt = page.shown.length - 1
    expect(page.shown[stalledAt]).toBe("failed")
    expect(page.steps[stalledAt]).toBe(step)

    // The failed state and the try that waits to load again both keep naming the step that failed.
    page.online = false
    await pass(2_000)
    expect(page.shown.slice(stalledAt)).toEqual(["failed", "retrying", "failed"])
    expect(page.steps.slice(stalledAt)).toEqual([step, step, step])
  }

  // A slow step that answers after a stall moves on and names the new step, though the state stays retrying.
  const resumed = load()
  resumed.watch.expect(STORAGE_SILENCE_MS, "storage")
  await resumed.pass(STORAGE_SILENCE_MS)
  expect(resumed.page.shown.at(-1)).toBe("failed")
  const before = resumed.page.shown.length
  resumed.watch.expect(NETWORK_SILENCE_MS, "network")
  expect(resumed.page.shown.length).toBeGreaterThan(before)
  expect(resumed.page.shown.at(-1)).toBe("retrying")
  expect(resumed.page.steps.at(-1)).toBe("network")
})
