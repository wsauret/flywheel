import { describe, expect, it } from "bun:test"

import { computeModalListHeight, computeModalWidth, computeResponsivePaneLayout } from "../../../../../src/tui/components/modal/modal-layout.js"

describe("modal layout helpers", () => {
  it("uses the full terminal width up to 84 columns, subject to a minimum", () => {
    expect(computeModalWidth(20, 76)).toBe(24)
    expect(computeModalWidth(30, 76)).toBe(30)
    expect(computeModalWidth(84, 76)).toBe(84)
    expect(computeModalWidth(85, 76)).toBe(76)
  })

  it("clamps the space left after chrome to the minimum and configured list maximum", () => {
    expect(computeModalListHeight(10, 12)).toBe(4)
    expect(computeModalListHeight(24, 12)).toBe(12)
    expect(computeModalListHeight(40, 12)).toBe(18)
    expect(computeModalListHeight(40, 12, 24)).toBe(24)
  })

  it("stacks session panes below 120 columns", () => {
    const layout = computeResponsivePaneLayout(119, 100, 20)

    expect(layout.mode).toBe("stacked")
    expect(layout.listWidth).toBe(100)
    expect(layout.previewWidth).toBe(100)
  })

  it("splits session panes at 120 columns and preserves the content width", () => {
    const layout = computeResponsivePaneLayout(120, 101, 20)

    expect(layout.mode).toBe("split")
    expect(layout.listWidth + layout.previewWidth + layout.gap).toBe(101)
    expect(Math.abs(layout.listWidth - layout.previewWidth)).toBeLessThanOrEqual(1)
  })
})
