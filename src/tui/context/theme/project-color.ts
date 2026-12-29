import { RGBA } from "@opentui/core"
import { projectColors } from "../../../protocol/settings/project-colors.js"
import type { TuiTheme } from "./tui-theme.js"

const rgb = ({ r, g, b }: RGBA) => ({ r: r * 255, g: g * 255, b: b * 255 })

// The theme proxy keeps its identity across theme changes. Cache the last
// palette by its actual inputs and only build it when a label needs it.
let last: { sources: readonly RGBA[]; colors: readonly RGBA[] } | undefined

/** The project's preset in this theme, or no override for an unassigned project. */
export function projectColor(theme: TuiTheme, slot: number | undefined): RGBA | undefined {
  if (slot === undefined) return undefined
  const { background, backgroundDrawer, backgroundDrawerSelected, warning, error } = theme
  const sources = [background, backgroundDrawer, backgroundDrawerSelected, warning, error]
  if (!last || sources.some((source, i) => source !== last?.sources[i])) {
    const colors = projectColors({
      background: rgb(background), backgroundDrawer: rgb(backgroundDrawer), backgroundDrawerSelected: rgb(backgroundDrawerSelected),
      warning: rgb(warning), error: rgb(error),
    })
    last = { sources, colors: colors.map(({ r, g, b }) => RGBA.fromInts(r, g, b)) }
  }
  return last.colors[slot]
}
