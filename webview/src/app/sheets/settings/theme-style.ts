import { createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { projectColors } from "../../../../../src/protocol/settings/project-colors.js"
import { namedTheme, THEMES } from "../../../../../src/protocol/settings/themes.js"
import { correctContrast, rgbContrastRatio, TEXT_MINIMUM_CONTRAST, type RgbColor } from "../../../../../src/protocol/settings/color-contrast.js"

type Palette = Exclude<(typeof THEMES)[keyof typeof THEMES], "system">
type Mode = "light" | "dark"
interface PaletteStyle {
  [token: `--fw-${string}`]: string
  "color-scheme"?: "dark"
}
const black = { r: 0, g: 0, b: 0 }
const white = { r: 255, g: 255, b: 255 }

function mix(a: RgbColor, b: RgbColor, amount: number): RgbColor {
  const channel = (x: number, y: number) => Math.round(x + (y - x) * amount)
  return { r: channel(a.r, b.r), g: channel(a.g, b.g), b: channel(a.b, b.b) }
}

function hex({ r, g, b }: RgbColor): string {
  return `#${[r, g, b].map(n => n.toString(16).padStart(2, "0")).join("")}`
}

function pole(color: RgbColor) {
  return rgbContrastRatio(color, black) > rgbContrastRatio(color, white) ? black : white
}

function fromHex(color: string, ground?: RgbColor) {
  const digits = color.length === 4 ? color.slice(1).replace(/./g, "$&$&") : color.slice(1)
  const byte = (i: number) => Number.parseInt(digits.slice(i, i + 2), 16)
  const rgb = { r: byte(0), g: byte(2), b: byte(4) }
  return ground && digits.length === 8 ? mix(ground, rgb, byte(6) / 255) : rgb
}

function projectPalette(bg: RgbColor, fg: RgbColor, menu: RgbColor, hover: RgbColor, warning: RgbColor, error: RgbColor) {
  // The rail blends 8% foreground into the page. A raised row adds another 10% on both rail and sheet.
  const rail = mix(bg, fg, 0.08)
  // Browsers can quantize the premultiplied fill and the retained ground separately.
  // Round both toward the text pole so neither selected surface loses contrast.
  const ink = pole(bg)
  const round = ink === white ? Math.ceil : Math.floor
  const alpha = Math.round(0.10 * 255) / 255
  const channel = (base: number, text: number) => round(base * (1 - alpha)) + round(text * alpha)
  const selection = (base: RgbColor) => ({ r: channel(base.r, fg.r), g: channel(base.g, fg.g), b: channel(base.b, fg.b) })
  const selected = [selection(rail), selection(menu)].reduce((a, b) => rgbContrastRatio(a, ink) < rgbContrastRatio(b, ink) ? a : b)
  return projectColors({ background: bg, backgroundDrawer: hover, backgroundDrawerSelected: selected, warning, error })
}

function palette(source: Palette, mode: Mode) {
  const colors = new Map(Object.entries({ ...source.theme, ...source.defs }))
  const read = (role: keyof Palette["theme"], ground?: RgbColor) => {
    const first = source.theme[role]
    let color = typeof first === "string" ? first : first[mode]
    while (!color.startsWith("#")) {
      const value = colors.get(color)
      if (value === undefined || typeof value === "number") throw new Error(`Missing theme color: ${role}`)
      color = typeof value === "string" ? value : value[mode]
    }
    return fromHex(color, ground)
  }
  const bg = read("background")
  const ink = pole(bg)
  const raised = mix(bg, ink, 0.06)
  const hover = mix(bg, ink, 0.12)
  const text = (role: keyof Palette["theme"]) => {
    const color = read(role, bg)
    return correctContrast(color, candidate => rgbContrastRatio(candidate, hover) >= TEXT_MINIMUM_CONTRAST,
      amount => mix(color, ink, amount), 0, 1)
  }
  const accent = text("primary")
  const fg = text("text")
  // The steps that tokens.css and each host's light set take from their own ground.
  const listGround = mix(bg, black, ink === white ? 0.16 : 0.06)
  const number = text("chatCodeNumber")
  const warning = text("warning")
  const error = text("error")
  return {
    ...Object.fromEntries(projectPalette(bg, fg, raised, hover, warning, error).map((color, slot) => [`project-${slot}`, color])),
    bg, fg, "fg-muted": text("textMuted"), "fg-prose": mix(fg, ink, 0.35), "fg-strong": mix(fg, ink, 0.82),
    "list-ground": listGround, "list-card": ink === white ? mix(listGround, fg, 0.10) : mix(listGround, white, 0.72),
    accent, "accent-fg": pole(accent), "accent-hover": mix(accent, ink, 0.15),
    secondary: raised, "secondary-hover": hover, "list-hover": hover,
    "input-bg": raised, "menu-bg": raised, "hover-bg": raised, "code-bg": raised,
    "input-border": mix(bg, ink, 0.26),
    error, success: text("success"), warning, info: text("info"),
    purple: text("secondary"), teal: text("accent"), orange: number,
    "tool-name": text("markdownStrong"),
    "diff-add-bg": mix(bg, read("diffAdded"), 0.12), "diff-del-bg": mix(bg, read("diffRemoved"), 0.12),
    "chat-code-keyword": text("chatCodeKeyword"), "chat-code-string": text("chatCodeString"),
    "chat-code-number": number, "chat-code-function": text("chatCodeFunction"), "chat-code-type": text("chatCodeType"),
  }
}

/** Set only the client root's palette. System and unset preferences inherit every host token. */
function themeStyle(name: string | undefined): PaletteStyle | undefined {
  const id = namedTheme(name)
  if (!id || id === "system") return undefined
  const dark = palette(THEMES[id], "dark")
  const light = palette(THEMES[id], "light")
  // Some named themes provide only a dark ground. Write uses the active color scheme independently.
  const darkOnly = pole(light.bg) === white
  const style: PaletteStyle = {}
  if (darkOnly) {
    style["color-scheme"] = "dark"
    style["--fw-input-backdrop"] = "var(--fw-input-backdrop-dark)"
  }
  const variants = new Map(Object.entries(light))
  for (const [role, color] of Object.entries(dark)) {
    style[`--fw-${role}`] = darkOnly ? hex(color) : `light-dark(${hex(variants.get(role)!)}, ${hex(color)})`
  }
  return style
}

/** Convert colors only when a different account theme arrives or the host switches appearance. */
export function createThemeStyle(read: Accessor<string | undefined>, account = false) {
  const name = createMemo(read)
  const named = createMemo(() => themeStyle(name()))
  if (!account) return named
  const scheme = matchMedia("(prefers-color-scheme: light)")
  const [light, setLight] = createSignal(scheme.matches)
  const update = () => setLight(scheme.matches)
  scheme.addEventListener("change", update)
  onCleanup(() => scheme.removeEventListener("change", update))
  return createMemo(() => {
    const style = named()
    if (style) return style
    // The host's own ground, which no named theme replaces.
    light()
    const css = getComputedStyle(document.documentElement)
    const token = (role: string) => fromHex(css.getPropertyValue(`--fw-${role}`).trim())
    const colors = projectPalette(token("host-bg"), token("fg"), token("menu-bg"), token("list-hover"), token("warning"), token("error"))
    const system: PaletteStyle = {}
    for (const [slot, color] of colors.entries()) system[`--fw-project-${slot}`] = hex(color)
    return system
  })
}
