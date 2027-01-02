import type { RGBA } from "@opentui/core"
import type { AgentRail, BackgroundMark } from "../../../protocol/client/work/background-index.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"

/** How the terminal draws the state of an agent or a command, in the agents list and in the transcript. */
export const MARKS = { running: "●", waiting: "○", done: "✓", failed: "✗", held: "‖", ended: "–" } as const satisfies { readonly [M in BackgroundMark]: string }

export function markColor(mark: BackgroundMark, theme: Pick<TuiTheme, "primary" | "success" | "error" | "textMuted">): RGBA {
  return mark === "running" ? theme.primary : mark === "done" ? theme.success : mark === "failed" ? theme.error : theme.textMuted
}

/** The line to a row of the agents list, on the first line of the row and on each line after it. */
export const RAILS = {
  pass: ["│  ", "│  "], tee: ["├─ ", "│  "], elbow: ["└─ ", "   "], none: ["   ", "   "],
} as const satisfies { readonly [R in AgentRail]: readonly [string, string] }

/** The same for an agent under a subagent in the transcript, where a level is as wide as a mark and its space. */
export const NESTED_RAILS = {
  pass: ["│ ", "│ "], tee: ["├ ", "│ "], elbow: ["└ ", "  "], none: ["  ", "  "],
} as const satisfies { readonly [R in AgentRail]: readonly [string, string] }
