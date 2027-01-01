import { expect, test } from "bun:test"
import { contrastRatio } from "../../../../../src/protocol/settings/color-contrast.js"
import { THEMES } from "../../../../../src/protocol/settings/themes.js"
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { generateSystemTheme } from "../../../../../src/tui/context/theme/system-theme.js"
import type { TuiTheme } from "../../../../../src/tui/context/theme/tui-theme.js"
import { reviewPalette } from "../../../../../src/tui/modules/review/view/palette.js"

const named = Object.entries(THEMES).flatMap(([id, theme]) => theme === "system" ? [] : (["dark", "light"] as const).map((mode): [string, TuiTheme] => [`${id} ${mode}`, resolveTheme(theme, mode)]))
const themes: [string, TuiTheme][] = [...named,
  ["system light", generateSystemTheme({ background: { r: 250, g: 250, b: 250 }, foreground: { r: 56, g: 58, b: 66 } }).theme],
  ["system dark", generateSystemTheme({ background: { r: 0, g: 0, b: 0 }, foreground: { r: 200, g: 200, b: 200 } }).theme]]

test("code, numbers and signs stay readable on every fill of the diff in every theme", () => {
  const failures: string[] = []
  for (const [name, theme] of themes) {
    const { row, word, syntax, number, sign, numberActive, gutter, expand, hunk } = reviewPalette(theme, false)
    for (const change of ["add", "remove", "same"] as const) {
      const rows = (["plain", "cursor", "span"] as const).map((state) => row(change, state) ?? theme.background)
      const check = (color: typeof number, fills: readonly (typeof number)[], role: string) => {
        for (const fill of fills) if (contrastRatio(color, fill) < 4.45) failures.push(`${name}: ${role} on ${change} is ${contrastRatio(color, fill).toFixed(2)}`)
      }
      for (const [role, color] of Object.entries(syntax ?? {})) check(color, [...rows, ...(word[change] ? [word[change]] : [])], role)
      check(number, rows, "number")
      if (change === "same") {
        check(number, [hunk ?? theme.background], "hunk")
        check(numberActive, [expand ?? theme.background], "expand")
      } else {
        check(sign[change], rows, "sign")
        const band = gutter[change] ?? theme.background
        check(numberActive, [band], "number")
        const ground = row("same", "plain") ?? theme.background
        if (contrastRatio(band, ground) <= contrastRatio(row(change, "plain") ?? ground, ground)) failures.push(`${name}: weak ${change} number band`)
      }
    }
  }
  expect(failures).toEqual([])
})

test("a terminal with few colors gets no fills and keeps added and removed text apart by color", () => {
  const palette = reviewPalette(resolveTheme(THEMES.flywheel, "dark"), true)
  expect([palette.row("add", "span"), palette.word.add, palette.syntax]).toEqual([undefined, undefined, undefined])
  expect(palette.text.add.equals(palette.text.remove)).toBe(false)
})
