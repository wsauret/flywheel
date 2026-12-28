import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { PickerRow } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { createRestingRow } from "../../../../../src/tui/modals/session-picker/create-resting-row.js"
import { feedProject } from "../../../../helpers/feed-projects.js"

const project = feedProject("data", [])
const row = (id: string, count = 1): PickerRow => ({ kind: "more", id, project, count })
const REST = 90

describe("createRestingRow", () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  /** A list whose cursor moves to a row, or to none while it is closed, some time after the step before. */
  function cursorList(first: PickerRow | undefined) {
    return createRoot((dispose) => {
      const [cursorRow, setCursorRow] = createSignal(first)
      const resting = createRestingRow(cursorRow)
      const shownAfter = (ms: number, next: PickerRow | undefined) => {
        jest.advanceTimersByTime(ms)
        setCursorRow(next)
        return resting()?.id
      }
      return { resting, shownAfter, [Symbol.dispose]: dispose }
    })
  }

  it("shows the first row and a single move at once, and of a run only the row where the cursor rests", () => {
    using list = cursorList(row("a"))
    expect(list.resting()?.id).toBe("a")
    expect(list.shownAfter(200, row("b"))).toBe("b")
    expect(list.shownAfter(30, row("c"))).toBe("b")
    expect(list.shownAfter(30, row("d"))).toBe("b")
    jest.advanceTimersByTime(REST - 1)
    expect(list.resting()?.id).toBe("b")
    jest.advanceTimersByTime(1)
    expect(list.resting()?.id).toBe("d")
  })

  it("shows the first row at once each time the list opens, also right after it loaded or closed, and still holds a run", () => {
    using list = cursorList(undefined)
    expect(list.shownAfter(3, row("a"))).toBe("a")
    expect(list.shownAfter(30, row("b"))).toBe("a")
    expect(list.shownAfter(30, undefined)).toBeUndefined()
    expect(list.shownAfter(30, row("c"))).toBe("c")
    expect(list.shownAfter(30, row("d"))).toBe("c")
    jest.advanceTimersByTime(REST)
    expect(list.resting()?.id).toBe("d")
  })

  it("keeps the facts of the row that shows current, and shows nothing once the list has no row", () => {
    using list = cursorList(row("a"))
    list.shownAfter(0, row("a", 7))
    expect(list.resting()).toMatchObject({ id: "a", count: 7 })
    expect(list.shownAfter(0, undefined)).toBeUndefined()
  })
})
