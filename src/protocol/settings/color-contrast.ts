export interface RgbColor { readonly r: number; readonly g: number; readonly b: number }

export const TEXT_MINIMUM_CONTRAST = 4.5

function linear(value: number, cutoff: number): number {
  return value <= cutoff ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

function luminance({ r, g, b }: RgbColor, scale: number, cutoff: number): number {
  return 0.2126 * linear(r / scale, cutoff) + 0.7152 * linear(g / scale, cutoff) + 0.0722 * linear(b / scale, cutoff)
}

/** Relative luminance of normalized channels, using the named-theme cutoff. */
function relativeLuminance(color: RgbColor): number {
  return luminance(color, 1, 0.03928)
}

function ratio(first: number, second: number): number {
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

/** Contrast of opaque 0..1 colors. Alpha is not composited. */
export function contrastRatio(foreground: RgbColor, background: RgbColor): number {
  return ratio(relativeLuminance(foreground), relativeLuminance(background))
}

/** WCAG 2 contrast of opaque sRGB channels in 0..255, including fractional channels. */
export function rgbContrastRatio(first: RgbColor, second: RgbColor): number {
  // System uses the current sRGB cutoff; named themes retain their existing cutoff.
  return ratio(luminance(first, 255, 0.04045), luminance(second, 255, 0.04045))
}

/**
 * Preserve a color that meets the caller's contrast policy; otherwise bisect its paint path 20 times.
 * The path must move monotonically from `start` toward a readable `end`. The caller owns gamut and hue constraints.
 */
export function correctContrast<Color>(
  color: Color,
  meets: (candidate: Color) => boolean,
  paint: (position: number) => Color,
  start: number,
  end: number,
): Color {
  if (meets(color)) return color
  let [low, high] = [start, end]
  for (let index = 0; index < 20; index++) {
    const middle = (low + high) / 2
    if (meets(paint(middle))) high = middle
    else low = middle
  }
  return paint(high)
}
