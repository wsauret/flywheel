import type { PROJECT_COLOR_COUNT } from "../../infra/projects/project-color.js"
import { correctContrast, rgbContrastRatio, TEXT_MINIMUM_CONTRAST, type RgbColor } from "./color-contrast.js"
import { oklchToRgb, rgbToOklch } from "./oklch.js"

/** Each preset has a position along the hues left free by the theme. */
const presets: readonly [name: string, position: number, soft?: true][] & { length: typeof PROJECT_COLOR_COUNT } = [
  ["Purple", 5 / 6], ["Mint", 1 / 6], ["Sky", 3 / 6], ["Pink", 1], ["Green", 0], ["Indigo", 4 / 6], ["Teal", 2 / 6],
  ["Rose", 0.9, true], ["Sage", 0.1, true], ["Ice", 0.5, true], ["Lavender", 0.7, true], ["Aqua", 0.3, true],
] as const
export const PROJECT_COLORS: readonly string[] = presets.map(([name]) => name)

interface ProjectTheme {
  readonly background: RgbColor
  readonly backgroundDrawer: RgbColor
  readonly backgroundDrawerSelected: RgbColor
  readonly warning: RgbColor
  readonly error: RgbColor
}

/** Leave 40 degrees on each side of both status hues. Ignore near-grey marks. */
function freeHues(theme: ProjectTheme): number[] {
  const marks = [theme.warning, theme.error].map(rgbToOklch).filter(({ c }) => c >= 0.03)
  const available = (hue: number) => marks.every(({ h }) => {
    const gap = Math.abs(h - hue)
    return Math.min(gap, 360 - gap) >= 40
  })
  let start = marks.length ? 140 : 0
  while (!available(start)) start = (start + 1) % 360
  if (marks.length) while (available((start + 359) % 360)) start = (start + 359) % 360
  const stretches: number[][] = []
  let stretch: number[] = []
  for (let i = 0; i < 360; i++) {
    const hue = (start + i) % 360
    if (available(hue)) {
      if (!stretch.length) stretches.push(stretch)
      stretch.push(hue)
    } else if (stretch.length) stretch = []
  }
  const free = stretches.filter((part) => part.length >= 30).flat()
  const usual = free.filter((h) => h >= 115 && h <= 350)
  return usual.length >= 150 ? usual : free
}

/** Paint the presets in order. All input and output channels are in 0..255. */
export function projectColors(theme: ProjectTheme): readonly RgbColor[] {
  const surfaces = [theme.background, theme.backgroundDrawer, theme.backgroundDrawerSelected]
  const pole = rgbContrastRatio(theme.background, { r: 255, g: 255, b: 255 }) >= rgbContrastRatio(theme.background, { r: 0, g: 0, b: 0 }) ? 1 : 0
  const free = freeHues(theme)
  function paint(h: number, c: number, start: number): RgbColor {
    const at = (l: number) => {
      const { r, g, b } = oklchToRgb({ l, c, h })
      return { r: Math.round(r), g: Math.round(g), b: Math.round(b) }
    }
    return correctContrast(at(start), (color) => surfaces.every((surface) => rgbContrastRatio(color, surface) >= TEXT_MINIMUM_CONTRAST), at, start, pole)
  }
  return presets.map(([, position, soft]) => {
    // SAFETY: Two 80-degree exclusions leave at least one arc longer than 30 degrees. Preset positions are in [0, 1].
    const hue = free[Math.round(position * (free.length - 1))]!
    const vivid = paint(hue, 0.15, pole ? 0.72 : 0.54)
    if (!soft) return vivid
    const { l } = rgbToOklch(vivid)
    // On mid-gray terminals even the vivid tone can be nearly black or white.
    const limit = pole ? Math.max(0.93, l + (1 - l) / 4) : Math.min(0.25, l * 0.75)
    return paint(hue, 0.075, pole ? Math.min(l + 0.13, limit) : Math.max(l - 0.15, limit))
  })
}
