import type { PROJECT_COLOR_COUNT } from "../../infra/projects/project-color.js"
import { correctContrast, rgbContrastRatio, TEXT_MINIMUM_CONTRAST, type RgbColor } from "./color-contrast.js"
import { oklchToRgb, rgbToOklch } from "./oklch.js"

/** Each preset has a position along the hues left free by the theme, and a step
 *  from the lightness that text needs (0) to the softest tone (1). Neighboring
 *  hues take different steps, because soft colors differ too little in hue alone. */
const presets: readonly [name: string, position: number, step: number][] & { length: typeof PROJECT_COLOR_COUNT } = [
  ["Purple", 0.82, 0.45], ["Mint", 0.16, 0.45], ["Sky", 0.46, 0.45], ["Pink", 1, 0], ["Green", 0, 0], ["Indigo", 0.7, 0], ["Teal", 0.3, 0],
  ["Rose", 0.9, 1], ["Sage", 0.1, 1], ["Ice", 0.5, 1], ["Lavender", 0.7, 1], ["Aqua", 0.3, 1],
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
  return presets.map(([, position, step]) => {
    // SAFETY: Two 80-degree exclusions leave at least one arc longer than 30 degrees. Preset positions are in [0, 1].
    const hue = free[Math.round(position * (free.length - 1))]!
    // A saturated tone of the hue finds the lightness that text needs here. No name uses that tone.
    const { l } = rgbToOklch(paint(hue, 0.15, pole ? 0.72 : 0.54))
    // On mid-gray terminals even that lightness can be nearly black or white.
    const limit = pole ? Math.max(0.93, l + (1 - l) / 4) : Math.min(0.25, l * 0.75)
    const softest = pole ? Math.min(l + 0.13, limit) : Math.max(l - 0.15, limit)
    // Dark text looks gray at a chroma that still colors light text.
    const chroma = step === 1 ? 0.075 : pole ? 0.085 : 0.12
    return paint(hue, chroma, l + (softest - l) * step)
  })
}
