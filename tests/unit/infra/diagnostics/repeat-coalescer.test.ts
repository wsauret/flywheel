import { describe, expect, it, jest } from "bun:test"
import { coalesceRepeats, type Repeats } from "../../../../src/infra/diagnostics/repeat-coalescer.js"

interface Report {
  readonly kind: "first" | "repeated"
  readonly key: string
  readonly detail: unknown
}

function recording(windowMs: number) {
  const reports: Report[] = []
  const coalescer = coalesceRepeats<number>({
    windowMs,
    first: (key, event) => { reports.push({ kind: "first", key, detail: event }) },
    repeated: (key, repeats: Repeats<number>) => { reports.push({ kind: "repeated", key, detail: { count: repeats.count, events: repeats.events } }) },
  })
  return { reports, coalescer }
}

describe("repeat coalescer", () => {
  it("counts repeats once per window and starts fresh after a silent window", () => {
    jest.useFakeTimers()
    try {
      const { reports, coalescer } = recording(10)
      coalescer.observe("stall", 1)
      coalescer.observe("stall", 2)
      coalescer.observe("stall", 3)
      jest.advanceTimersByTime(9)
      expect(reports).toEqual([{ kind: "first", key: "stall", detail: 1 }])
      jest.advanceTimersByTime(1)
      expect(reports[1]).toEqual({ kind: "repeated", key: "stall", detail: { count: 2, events: [2, 3] } })
      jest.advanceTimersByTime(10)
      coalescer.observe("stall", 4)
      coalescer.end()
      expect(reports.slice(2)).toEqual([{ kind: "first", key: "stall", detail: 4 }])
    } finally {
      jest.useRealTimers()
    }
  })

  it("ends one condition without touching another", () => {
    const { reports, coalescer } = recording(60_000)

    coalescer.observe("a", 1)
    coalescer.observe("b", 3)
    coalescer.observe("a", 2)
    coalescer.observe("b", 4)
    coalescer.end("a")

    expect(reports).toEqual([
      { kind: "first", key: "a", detail: 1 },
      { kind: "first", key: "b", detail: 3 },
      { kind: "repeated", key: "a", detail: { count: 1, events: [2] } },
    ])
    coalescer.observe("a", 5)
    coalescer.end()
    expect(reports.slice(3)).toEqual([
      { kind: "first", key: "a", detail: 5 },
      { kind: "repeated", key: "b", detail: { count: 1, events: [4] } },
    ])
  })

  it("counts every repeat but keeps a bounded sample of them", () => {
    const { reports, coalescer } = recording(60_000)

    for (let event = 0; event <= 5_000; event += 1) coalescer.observe("flood", event)
    coalescer.end()

    const repeated = reports.at(-1)?.detail
    expect(repeated).toMatchObject({ count: 5_000 })
    if (typeof repeated !== "object" || repeated === null || !("events" in repeated) || !Array.isArray(repeated.events)) throw new Error("no sample")
    expect(repeated.events.length).toBeLessThan(5_000)
    expect(repeated.events[0]).toBe(1)
  })
})
