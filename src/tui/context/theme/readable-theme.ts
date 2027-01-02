import { RGBA } from "@opentui/core"
import { contrastRatio, correctContrast, middleTextStep, TEXT_MINIMUM_CONTRAST, type RgbColor } from "../../../protocol/settings/color-contrast.js"
import { oklchToRgb, rgbToOklch } from "../../../protocol/settings/oklch.js"
import type { TuiTheme } from "./tui-theme.js"

const UI_SURFACES = ["background", "backgroundRaised", "backgroundPanel", "backgroundElement", "backgroundMenu"] as const
// The session list draws interface text alone, so transcript colors keep clear of these.
const DRAWER_SURFACES = ["backgroundDrawer", "backgroundDrawerSelected"] as const
const DIFF_SURFACES = ["diffAddedBg", "diffRemovedBg", "diffContextBg", "diffAddedLineNumberBg", "diffRemovedLineNumberBg"] as const
const BODY = ["text", "textBright", "markdownText", "markdownCodeBlock", "diffLineNumber"] as const
const INTERFACE_LABELS = [
  "primary", "primaryBright", "secondary", "sessionMessage", "accent", "phaseName", "agentName", "error", "warning", "success", "info",
  "textMuted", "textSubtle", "selectedListItemText",
] as const
const TRANSCRIPT_LABELS = [
  "diffHunkHeader", "diffContext",
  "markdownHeading", "markdownLink", "markdownLinkText", "markdownCode", "markdownBlockQuote", "markdownEmph",
  "markdownStrong", "markdownHorizontalRule", "markdownListItem", "markdownListEnumeration", "markdownImage", "markdownImageText",
  "chatCodeComment", "chatCodeKeyword", "chatCodeFunction", "chatCodeVariable", "chatCodeString",
  "chatCodeNumber", "chatCodeType", "chatCodeOperator", "chatCodePunctuation",
] as const
// About the ground-to-element step of mercury and peach light, the subtlest bundled steps
// that still read as a highlight. Hover and landing highlights paint the element fill, so a
// theme below this step shows none.
const ELEMENT_MINIMUM_LIGHTNESS_STEP = 0.03
// The bundled panel shades differ too much for this: many are lighter than their ground.
const DRAWER_LIGHTNESS_STEP = 0.04
// About #050505. Below it no display shows a step of OKLCH lightness.
const DARKEST_DRAWER_LIGHTNESS = 0.12
const MUTED = ["textMuted", "chatCodeComment", "chatCodePunctuation", "markdownBlockQuote", "markdownHorizontalRule", "diffContext", "diffLineNumber"] as const
const BODY_HIERARCHY = ["text", "markdownText", "markdownCodeBlock", "selectedListItemText"] as const

interface ReadabilityOptions {
  hueSources?: TuiTheme
  preserveReportedBody?: boolean
}

function channels(color: RGBA): RgbColor {
  return { r: color.r * 255, g: color.g * 255, b: color.b * 255 }
}

function perceptual(color: RGBA) {
  return rgbToOklch(channels(color))
}

function paint(source: ReturnType<typeof perceptual>, l: number): RGBA {
  const rgb = oklchToRgb({ ...source, l })
  return RGBA.fromInts(Math.round(rgb.r), Math.round(rgb.g), Math.round(rgb.b))
}

function opaqueOn(color: RGBA, background: RGBA): RGBA {
  if (color.a === 1) return color
  return RGBA.fromInts(
    Math.round((color.r * color.a + background.r * (1 - color.a)) * 255),
    Math.round((color.g * color.a + background.g * (1 - color.a)) * 255),
    Math.round((color.b * color.a + background.b * (1 - color.a)) * 255),
  )
}

function correct(color: RGBA, surfaces: readonly [RGBA, ...RGBA[]], pole: 0 | 1, minimum?: RGBA, hueSource: RGBA = color, minimumFactor: 1 | 1.15 = 1): RGBA {
  // Cursor supplies translucent muted text and Cursor/Mercury supply translucent diff fills.
  // Resolve these against their ground once so contrast describes the rendered opaque color.
  const ground = surfaces[0]
  const opaque = opaqueOn(color, ground)
  const source = perceptual(opaqueOn(hueSource, ground))
  return correctContrast(opaque, candidate => surfaces.every(surface =>
    contrastRatio(candidate, surface) >= Math.max(TEXT_MINIMUM_CONTRAST, minimum ? minimumFactor * contrastRatio(minimum, surface) : 0)),
  l => paint(source, l), perceptual(opaque).l, pole)
}

/** Moves a fill until the eye can tell it from the ground, keeping its hue. It steps toward the
 *  text pole, the usual direction of a hover, unless that would leave pole text unreadable on it. */
function distinctFrom(ground: RGBA, fill: RGBA, pole: RGBA, direction: 0 | 1): RGBA {
  const groundLightness = perceptual(ground).l
  const source = perceptual(fill)
  const distinct = (candidate: RGBA) => Math.abs(perceptual(candidate).l - groundLightness) >= ELEMENT_MINIMUM_LIGHTNESS_STEP
  const towardPole = correctContrast(fill, distinct, l => paint(source, l), source.l, direction)
  if (contrastRatio(pole, towardPole) >= TEXT_MINIMUM_CONTRAST) return towardPole
  return correctContrast(fill, distinct, l => paint(source, l), source.l, direction === 1 ? 0 : 1)
}

/** The surface of the session list on `ground`, one lightness step darker. A ground with no room
 *  below it, or whose text pole would not be readable there, takes the step lighter. */
export function drawerSurface(ground: RGBA): RGBA {
  const source = perceptual(ground)
  const darker = source.l - DRAWER_LIGHTNESS_STEP
  if (darker >= DARKEST_DRAWER_LIGHTNESS && contrastRatio(textPole(ground), paint(source, darker)) >= TEXT_MINIMUM_CONTRAST) return paint(source, darker)
  return paint(source, Math.max(source.l, DARKEST_DRAWER_LIGHTNESS) + DRAWER_LIGHTNESS_STEP)
}

/** The highest-contrast pole follows the rendered ground, not the mode label. */
export function textPole(background: RGBA): RGBA {
  const black = RGBA.fromInts(0, 0, 0)
  const white = RGBA.fromInts(255, 255, 255)
  return contrastRatio(white, background) >= contrastRatio(black, background) ? white : black
}

/**
 * Correct text on its rendered fills, preserving readable colors and the main ground.
 * Secondary fills move only when the text pole cannot reach the shared contrast floor;
 * the element fill also moves when it is too close to the ground to show a highlight.
 * Lightness corrections retain source hue and never increase source chroma.
 * Subdued construction uses the normal palette as its hue source to avoid repeated byte-rounding drift.
 * Body roles target 1.15 times semantic muted contrast. A readable terminal-reported body
 * takes priority over that preferred gap; preserving it never bypasses the contrast floor.
 */
export function readableTheme(original: TuiTheme, { hueSources = original, preserveReportedBody = false }: ReadabilityOptions = {}): TuiTheme {
  const theme = { ...original }
  const pole = textPole(theme.background)
  const direction = pole.r === 1 ? 1 : 0
  for (const key of [...UI_SURFACES, ...DRAWER_SURFACES, ...DIFF_SURFACES]) {
    if (key !== "background") theme[key] = correct(opaqueOn(theme[key], theme.background), [pole], direction === 1 ? 0 : 1)
  }
  theme.backgroundElement = distinctFrom(theme.background, theme.backgroundElement, pole, direction)
  theme.backgroundDrawerSelected = distinctFrom(theme.backgroundDrawer, theme.backgroundElement, pole, direction)
  const ui: [RGBA, ...RGBA[]] = [theme.background, ...UI_SURFACES.slice(1).map(key => theme[key])]
  const withDrawer: [RGBA, ...RGBA[]] = [...ui, ...DRAWER_SURFACES.map(key => theme[key])]
  const all: [RGBA, ...RGBA[]] = [...withDrawer, ...DIFF_SURFACES.map(key => theme[key])]
  for (const key of BODY) theme[key] = correct(theme[key], all, direction, undefined, hueSources[key])
  for (const key of INTERFACE_LABELS) theme[key] = correct(theme[key], withDrawer, direction, undefined, hueSources[key])
  for (const key of TRANSCRIPT_LABELS) theme[key] = correct(theme[key], ui, direction, undefined, hueSources[key])
  theme.diffContext = correct(theme.diffContext, [...ui, theme.diffContextBg], direction)
  theme.diffAdded = correct(theme.diffAdded, [theme.diffAddedBg], direction)
  theme.diffRemoved = correct(theme.diffRemoved, [theme.diffRemovedBg], direction)
  for (const key of ["diffHighlightAdded", "diffHighlightRemoved"] as const) {
    theme[key] = correct(theme[key], [theme.background], direction)
  }
  // Byte RGB can place two nearest readable steps in the wrong hierarchy.
  theme.textSubtle = correct(theme.textSubtle, ui, direction, theme.textMuted, hueSources.textSubtle)
  for (const key of [...MUTED, "textSubtle"] as const) {
    for (const body of BODY_HIERARCHY) {
      theme[body] = correct(theme[body], all, direction, theme[key], hueSources[body])
    }
  }
  if (!preserveReportedBody) {
    for (const body of BODY_HIERARCHY) {
      theme[body] = correct(theme[body], ui, direction, theme.textMuted, hueSources[body], 1.15)
    }
  }
  return theme
}

/** The color of a finished agent's result in the agents list: between its name in `textBright` and its facts in
 *  `textMuted`. It is `text`, except in a theme whose `text` is almost as bright as `textBright`. */
export function agentResultColor(theme: TuiTheme): RGBA {
  const { r, g, b } = middleTextStep(channels(theme.text), channels(theme.textBright), channels(theme.textMuted))
  return RGBA.fromInts(Math.round(r), Math.round(g), Math.round(b))
}

/** An opaque, readable subdued view. Fills and non-text decoration remain unchanged. */
export function subduedTheme(theme: TuiTheme): Readonly<TuiTheme> {
  const subdued = { ...theme }
  const ground = perceptual(theme.background).l
  for (const key of [...BODY, ...INTERFACE_LABELS, ...TRANSCRIPT_LABELS, "diffAdded", "diffRemoved"] as const) {
    const source = perceptual(theme[key])
    subdued[key] = paint(source, ground + (source.l - ground) * theme.thinkingOpacity)
  }
  return readableTheme(subdued, { hueSources: theme })
}
