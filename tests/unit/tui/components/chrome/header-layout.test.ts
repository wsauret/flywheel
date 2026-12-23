import { describe, expect, it } from "bun:test"
import { layoutHeader, wholeTabs } from "../../../../../src/tui/components/chrome/header-layout.js"
import { formatClock } from "../../../../../src/protocol/client/format.js"

const OPEN = 4
/** Blocks for `24% ctx`, `$0.74`, `~$0.23`, a clock, and `101 tok/s`. */
const readings = (clock: string): number[] => ["24% ctx", "$0.74", "~$0.23", clock, "101 tok/s"].map((text, index) => text.length + (index === 0 ? 2 : 3))

describe("the terminal header's layout", () => {
  it("keeps the person's tabs first, and gives the readings the rest up to the first that does not fit", () => {
    const at = (keep: number) => {
      const { tabsShown, readingsShown } = layoutHeader({ columns: 98, open: OPEN, keep, readings: readings("3m 10s") })
      return { tabsShown, readingsShown }
    }
    expect(at(1)).toEqual({ tabsShown: 2, readingsShown: 5 })
    expect(at(3)).toEqual({ tabsShown: 3, readingsShown: 3 })
    expect(at(4)).toEqual({ tabsShown: 4, readingsShown: 1 })
    // A narrow reading behind one that does not fit stays out.
    expect(layoutHeader({ columns: 60, open: OPEN, keep: 1, readings: [10, 40, 3] }).readingsShown).toBe(1)
  })

  it("shows more whole tabs in the room that the readings do not need", () => {
    expect(layoutHeader({ columns: 118, open: OPEN, keep: 1, readings: [9] })).toEqual({ line: true, tabsColumns: 108, tabsShown: 4, readingsShown: 1 })
    expect(layoutHeader({ columns: 78, open: OPEN, keep: 0, readings: [] })).toMatchObject({ line: false, tabsColumns: 78, tabsShown: 3 })
  })

  it("limits the kept tabs to the open chats and to what the row holds", () => {
    expect(layoutHeader({ columns: 98, open: 1, keep: 9, readings: readings("3m 10s") })).toMatchObject({ tabsShown: 1, readingsShown: 5 })
    expect(layoutHeader({ columns: 30, open: OPEN, keep: 9, readings: [40] })).toMatchObject({ tabsShown: 1, readingsShown: 0 })
  })

  it("gives the readings the tabs' room when the person keeps none, or when no whole tab fits", () => {
    const wide = [20, 20, 20, 20]
    expect(layoutHeader({ columns: 93, open: OPEN, keep: 0, readings: wide })).toMatchObject({ tabsShown: 0, readingsShown: 4, tabsColumns: 12 })
    expect(layoutHeader({ columns: 24, open: OPEN, keep: 1, readings: [9] })).toMatchObject({ tabsShown: 0, readingsShown: 1 })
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

  it("keeps the same screen when the count on screen becomes the saved count", () => {
    for (let columns = 20; columns <= 220; columns++) {
      for (let keep = 0; keep <= OPEN; keep++) {
        const shown = layoutHeader({ columns, open: OPEN, keep, readings: readings("3m 10s") })
        expect(layoutHeader({ columns, open: OPEN, keep: shown.tabsShown, readings: readings("3m 10s") })).toEqual(shown)
      }
    }
  })

  it("counts only whole tabs with the controls that they need", () => {
    // Two tabs and the new-tab control, without arrows when they are all.
    expect([44, 45].map((columns) => wholeTabs(columns, 2))).toEqual([1, 2])
    expect([27, 28, 48, 49].map((columns) => wholeTabs(columns, 3))).toEqual([0, 1, 1, 2])
  })
})
