import { describe, expect, it } from "bun:test"
import { layoutHeader, wholeTabs } from "../../../../../src/tui/components/chrome/header-layout.js"
import { formatClock } from "../../../../../src/protocol/client/format.js"

const OPEN = 4
/** The whole tabs and the readings that share a row. */
function shares(input: Parameters<typeof layoutHeader>[0]) {
  const { tabsColumns, readingsShown } = layoutHeader(input)
  return { tabs: wholeTabs(tabsColumns, input.open), readings: readingsShown }
}
/** Blocks for `24% ctx`, `$0.74`, `~$0.23`, a clock, and `101 tok/s`. */
const readings = (clock: string): number[] => ["24% ctx", "$0.74", "~$0.23", clock, "101 tok/s"].map((text, index) => text.length + (index === 0 ? 2 : 3))

describe("the terminal header's layout", () => {
  it("keeps the person's tabs first, and gives the readings the rest up to the first that does not fit", () => {
    const at = (keep: number) => shares({ columns: 98, open: OPEN, keep, readings: readings("3m 10s") })
    expect(at(1)).toEqual({ tabs: 2, readings: 5 })
    expect(at(3)).toEqual({ tabs: 3, readings: 3 })
    expect(at(4)).toEqual({ tabs: 4, readings: 1 })
    // A narrow reading behind one that does not fit stays out.
    expect(layoutHeader({ columns: 60, open: OPEN, keep: 1, readings: [10, 40, 3] }).readingsShown).toBe(1)
  })

  it("shows more whole tabs in the room that the readings do not need", () => {
    expect(layoutHeader({ columns: 118, open: OPEN, keep: 1, readings: [9] })).toEqual({ tabsColumns: 109, readingsShown: 1 })
    expect(layoutHeader({ columns: 78, open: OPEN, keep: 0, readings: [] })).toEqual({ tabsColumns: 78, readingsShown: 0 })
  })

  it("uses every column of the row", () => {
    // Four tabs and the new-tab control take 87 columns.
    expect([95, 96].map((columns) => shares({ columns, open: OPEN, keep: OPEN, readings: [9] }).readings)).toEqual([0, 1])
  })

  it("limits the kept tabs to the open chats and to what the row holds", () => {
    expect(shares({ columns: 98, open: 1, keep: 9, readings: readings("3m 10s") })).toEqual({ tabs: 1, readings: 5 })
    expect(shares({ columns: 30, open: OPEN, keep: 9, readings: [40] })).toEqual({ tabs: 1, readings: 0 })
  })

  it("gives the readings the tabs' room when the person keeps none, or when no whole tab fits", () => {
    // The switcher that replaces the tabs takes 12 columns.
    expect(shares({ columns: 92, open: OPEN, keep: 0, readings: [20, 20, 20, 20] })).toEqual({ tabs: 0, readings: 4 })
    expect(shares({ columns: 24, open: OPEN, keep: 1, readings: [9] })).toEqual({ tabs: 0, readings: 1 })
  })

  it("changes neither the tabs nor the readings when the clock ticks from 9 to 10 seconds, at any width from 80 to 220", () => {
    for (let width = 80; width <= 220; width++) {
      for (const keep of [0, 1, 2]) {
        const at = (ms: number) => layoutHeader({ columns: width - 2, open: OPEN, keep, readings: readings(formatClock(ms)) })
        expect(at(190_000)).toEqual(at(189_000))
        expect(at(10_000)).toEqual(at(9_000))
      }
    }
  })

  it("counts only whole tabs with the controls that they need", () => {
    // Two tabs and the new-tab control, without arrows when they are all.
    expect([44, 45].map((columns) => wholeTabs(columns, 2))).toEqual([1, 2])
    expect([27, 28, 48, 49].map((columns) => wholeTabs(columns, 3))).toEqual([0, 1, 1, 2])
  })
})
