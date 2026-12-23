/** The sizes and colors of the recorded terminals. */
import type { TerminalColors } from "../uat/tmux-driver.js"

export interface Size {
  readonly columns: number
  readonly rows: number
}

/** The light terminal that the still screens follow. Its background is the paper of the home page (`--sheet`). */
export const PAPER: TerminalColors = {
  background: "#fffdf5",
  foreground: "#100f0f",
  palette: [
    "#100f0f", "#af3029", "#66800b", "#ad8301", "#205ea6", "#a02f6f", "#24837b", "#cecdc3",
    "#6f6e69", "#d14d41", "#879a39", "#d0a215", "#4385be", "#ce5d97", "#3aa99f", "#fffcf0",
  ],
}

export const PROMPT = "~/code/shop $"

export const atPrompt = (pane: string) => pane.trimEnd().endsWith(PROMPT)
