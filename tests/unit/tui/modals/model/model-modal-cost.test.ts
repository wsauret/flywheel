import { describe, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { costBarText, priceHeaderText, priceValueText } from "../../../../../src/tui/modals/model/model-modal-cost.js"
import { styledTextContent, theme } from "./_model-modal-fixtures.js"
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }

/** The marker's column in the picker's full-width bar, or -1 with no marker. */
function markerColumn(value: number | undefined, highest: number): number {
  return styledTextContent(costBarText(value, highest, theme, 52)).indexOf("●")
}

describe("model modal cost presentation", () => {
  test("spreads everyday prices along the bar beside a very cheap or a very expensive model", () => {
    expect([0, 0.1, 1.5, 2, 3, 4, 8].map((price) => markerColumn(price, 8))).toEqual([0, 6, 22, 26, 31, 36, 51])
    expect([0.1, 2, 4, 8, 15].map((price) => markerColumn(price, 15))).toEqual([4, 19, 26, 37, 51])
    expect(markerColumn(undefined, 8)).toBe(-1)
  })

  test("draws a white marker without losing the gradient", () => {
    const white = RGBA.fromInts(255, 255, 255)
    const bar = costBarText(1, 4, theme, 9)
    expect(styledTextContent(bar)).toBe("━━━━●━━━━")
    expect(bar.chunks.find((chunk) => chunk.text === "●")?.fg).toEqual(white)
    expect(bar.chunks[0]?.fg).toEqual(theme.success)
    expect(bar.chunks.at(-1)?.fg).toEqual(theme.error)
  })

  test("uses resolved semantic colors in dark and light themes", () => {
    for (const mode of ["dark", "light"] as const) {
      const resolved = resolveTheme(flywheelTheme, mode)
      const colors = costBarText(undefined, 1, resolved, 7).chunks.map((chunk) => chunk.fg)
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
    expect(styledTextContent(costBarText(undefined, 0, theme, 82))).toBe("")
  })
})
