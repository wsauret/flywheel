import { expect, test } from "bun:test"
import { coalescedRuns } from "../../../../src/infra/async/coalesced-runs.js"

test("runs one at a time, and calls during a run get one more run after it, which starts after they asked", async () => {
  const gates: PromiseWithResolvers<void>[] = []
  const events: string[] = []
  const run = coalescedRuns(async () => {
    const gate = Promise.withResolvers<void>()
    gates.push(gate)
    events.push(`start ${gates.length}`)
    await gate.promise
    events.push(`end ${gates.length}`)
  })

  const first = run()
  const during = [run(), run(), run()]
  void Promise.all(during).then(() => { events.push("callers during the first run settled") })
  expect(events).toEqual(["start 1"])
  gates[0]?.resolve()
  await Bun.sleep(1)
  // Three calls asked during the first run: one run serves them, and no run overlaps another.
  expect(events).toEqual(["start 1", "end 1", "start 2"])
  gates[1]?.resolve()
  await Promise.all([first, ...during])
  await Bun.sleep(1)
  expect(events).toEqual(["start 1", "end 1", "start 2", "end 2", "callers during the first run settled"])

  // Nothing asked during the second run, so the next call starts a new one.
  const later = run()
  expect(events.at(-1)).toBe("start 3")
  gates[2]?.resolve()
  await later
})

test("a task that throws before its first await rejects that call only, and the next call runs again", async () => {
  let runs = 0
  const run = coalescedRuns(() => {
    runs += 1
    if (runs === 1) throw new Error("boom")
  })

  const failure = await run().catch((error: unknown) => error)
  expect(failure).toEqual(new Error("boom"))
  await run()
  expect(runs).toBe(2)
})

test("a call that the task makes before its first await gets one more run, which overlaps no other", async () => {
  const events: string[] = []
  let starts = 0
  let inner: Promise<void> | undefined
  const run = coalescedRuns(async () => {
    starts += 1
    const started = starts
    events.push(`start ${started}`)
    if (started === 1) inner = run()
    await Promise.resolve()
    events.push(`end ${started}`)
  })

  await run()
  await inner
  expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"])
})
