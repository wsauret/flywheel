import { describe, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { costBarText, priceHeaderText, priceValueText } from "../../../../../src/tui/modals/model/model-modal-cost.js"
import { styledTextContent, theme } from "./_model-modal-fixtures.js"
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }

/** The marker's column in a 1 to 100 bar of width nine, or -1 with no marker. */
function markerColumn(value: number | undefined): number {
  return styledTextContent(costBarText(value, [1, 100], theme, 9)).indexOf("●")
}

describe("model modal cost presentation", () => {
  test("places a white logarithmic marker at the boundaries and midpoint without losing the gradient", () => {
    expect(markerColumn(1)).toBe(0)
    expect(markerColumn(100)).toBe(8)
    expect(markerColumn(undefined)).toBe(-1)
    const white = RGBA.fromInts(255, 255, 255)
    const bar = costBarText(10, [1, 10, 100], theme, 9)
    expect(styledTextContent(bar)).toBe("━━━━●━━━━")
    expect(bar.chunks.find((chunk) => chunk.text === "●")?.fg).toEqual(white)
    expect(bar.chunks[0]?.fg).toEqual(theme.success)
    expect(bar.chunks.at(-1)?.fg).toEqual(theme.error)
  })

  test("uses resolved semantic colors in dark and light themes", () => {
    for (const mode of ["dark", "light"] as const) {
      const resolved = resolveTheme(flywheelTheme, mode)
      const colors = costBarText(undefined, [1], resolved, 7).chunks.map((chunk) => chunk.fg)
      expect(colors).toHaveLength(7)
      expect([colors[0], colors[2], colors[4], colors[6]]).toEqual([resolved.success, resolved.info, resolved.primary, resolved.error])
    }
  })

  test("aligns zero, sub-cent, and decimal rates under the three price headings", () => {
    const header = styledTextContent(priceHeaderText(theme))
    expect(header).toBe("Input            Cached input     Output           ")
    expect(styledTextContent(priceValueText({ input: 0, cacheRead: 0.0025, output: 2.5 }, theme)))
      .toBe("$0 / 1M          $0.0025 / 1M     $2.50 / 1M       ")
  })

  test("shows unavailable cache and all unavailable values without cost", () => {
    expect(styledTextContent(priceValueText({ input: 1, output: 2 }, theme))).toBe("$1 / 1M          n/a              $2 / 1M          ")
    expect(styledTextContent(priceValueText(undefined, theme))).toBe("Pricing unavailable")
    expect(styledTextContent(costBarText(undefined, [], theme, 82))).toBe("")
  })
})
