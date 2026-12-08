import type { RGBA } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, onCleanup } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { createTerminalWriter, type NativeOutput } from "../terminal/terminal-writer.js"

/** OSC 11 sequence that sets the terminal's default background color. */
function oscDefaultBackground(color: RGBA): string {
  const [r, g, b] = color.toInts()
  const hex = ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)
  return `\x1b]11;#${hex}\x07`
}

/**
 * Keep the terminal's default background color synced to the active theme,
 * only while base surfaces actually sit on the default background.
 *
 * Under compatible rendering (Terminal.app, or the setting forced on) base
 * surfaces render without an explicit background so box glyphs native-draw
 * connected (see context/theme/terminal-capabilities.ts, baseSurfacesUseDefaultBackground), and OSC 11 makes the
 * terminal's default background the theme background: the frame keeps theme
 * colors and follows theme switches while borders stay connected. In
 * explicit mode the theme background is painted per cell and the terminal's
 * own default background is restored (OSC 111), which also unwinds a live
 * toggle. The exit paths in app.tsx restore the terminal the same way.
 * The output must be the renderer's NativeSession. A refused background
 * waits for idle, then retries only the latest background. Reset, system
 * selection, and disposal cancel pending bytes.
 */
export function createTerminalBackground(output: NativeOutput): void {
  const renderer = useRenderer()
  const themeContext = useTheme()
  const writer = createTerminalWriter(output, renderer)
  onCleanup(() => { writer.replace(undefined) })
  createEffect(() => {
    if (renderer.isDestroyed || !themeContext.terminalColorsReady || themeContext.themeName === "system") {
      writer.replace(undefined)
    } else if (themeContext.baseBackground === undefined) {
      writer.replace(new TextEncoder().encode(oscDefaultBackground(themeContext.theme.background)))
    } else {
      writer.replace(undefined)
      renderer.resetTerminalBgColor()
    }
  })
}
