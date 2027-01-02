import { describe, expect, it } from "bun:test"
import { catchUpGroups, catchUpMore, catchUpPlace, catchUpSince, createCatchUpStages } from "../../../../../src/protocol/modules/catch-up/client.js"
import type { CatchUpContent, CatchUpView } from "../../../../../src/protocol/modules/catch-up/index.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"

const text = (id: string, timestamp: number): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp })
const line = { text: "A line.", source: { kind: "message", entryId: "m" } } as const
const content: CatchUpContent = { headline: "Stands.", needsYou: [], done: [line, line], open: [line] }
const view = (ready: boolean): CatchUpView => ({ id: "c", since: 1, anchor: { entryId: "b", at: 20 }, ...(ready ? { content } : {}) })

describe("catch-up in a client", () => {
  it("says since when in local time", () => {
    const now = new Date(2027, 0, 1, 9, 5).getTime()
    expect(catchUpSince(new Date(2027, 0, 1, 7, 4).getTime(), now)).toBe("Since 07:04")
    expect(catchUpSince(new Date(2026, 11, 31, 18, 53).getTime(), now)).toBe("Since yesterday, 18:53")
    expect(catchUpSince(new Date(2026, 11, 28, 18, 53).getTime(), now)).toBe("Since Monday, 18:53")
    expect(catchUpSince(new Date(2026, 11, 12, 18, 53).getTime(), now)).toBe("Since Dec 12, 2026, 18:53")
  })

  it("leaves out an empty group and counts the rest", () => {
    expect(catchUpGroups(content).map(({ label }) => label)).toEqual(["Done", "Still open"])
    expect(catchUpMore(content)).toBe("Show 3 details")
    expect(catchUpMore({ ...content, done: [], open: [] })).toBeUndefined()
  })

  it("shows late text as its headline until the person asks for the rest, and ready text whole", () => {
    const stages = createCatchUpStages()
    expect(stages.stage(view(false))).toBe("writing")
    expect(stages.stage(view(true))).toBe("headline")
    stages.open("c")
    expect(stages.stage(view(true))).toBe("whole")
    expect(createCatchUpStages().stage(view(true))).toBe("whole")
  })

  it("stands below the last block of its anchor, whatever came later", () => {
    const blocks = [text("a", 10), text("b:0", 20), text("b:1", 20), text("c", 20)]
    expect(catchUpPlace(view(true), blocks, true)).toBe(2)
  })

  it("stands at the nearest later row when the window does not hold its anchor", () => {
    expect(catchUpPlace(view(true), [text("c", 30), text("d", 40)], true)).toBe(-1)
    expect(catchUpPlace(view(true), [text("a", 10), text("c", 30)], true)).toBe(0)
    expect(catchUpPlace(view(true), [text("a", 10)], true)).toBe(0)
    expect(catchUpPlace(view(true), [text("a", 10)], false)).toBeUndefined()
    expect(catchUpPlace(view(true), [], true)).toBeUndefined()
  })
})
