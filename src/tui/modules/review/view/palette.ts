import { RGBA } from "@opentui/core"
import { blendToward } from "../../../context/theme/color-contrast.js"
import { textPole } from "../../../context/theme/readable-theme.js"
import type { SyntaxColors } from "../../../context/theme/syntax-colors.js"
import type { TuiTheme } from "../../../context/theme/tui-theme.js"
import type { LineRow } from "../file-rows.js"

export type RowState = "plain" | "cursor" | "span"

/** Match the pull request palette to the polarity of the terminal. Terminals with few colors use signs and ink alone. */
export function reviewPalette(theme: TuiTheme, few: boolean) {
  const dark = textPole(theme.background).r === 1
  const color = (night: string, day: string) => RGBA.fromHex(dark ? night : day)
  const ink = color("#f0f6fc", "#1f2328")
  const blue = color("#79c0ff", "#0550ae")
  const muted = color("#b1bac4", "#424a53")
  const syntax: SyntaxColors | undefined = few ? undefined : {
    text: ink, comment: muted, keyword: color("#ff9992", "#a40e26"), function: color("#d2a8ff", "#6639ba"),
    variable: ink, string: color("#a5d6ff", "#0a3069"), number: blue, type: color("#ffb86c", "#803b00"),
    operator: blue, punctuation: ink,
  }
  const text = few ? { add: theme.diffAdded, remove: theme.diffRemoved, same: theme.text } : { add: ink, remove: ink, same: ink }
  const fill = (night: string, day: string) => few ? undefined : color(night, day)
  const ground = { same: fill("#0d1117", "#ffffff"), add: fill("#14291f", "#dafbe1"), remove: fill("#2a191f", "#ffebe9") }
  const word = { same: undefined, add: fill("#204a32", "#aceebb"), remove: fill("#60282e", "#ffcecb") }
  const lift = (state: "cursor" | "span") => {
    const tint = (base: RGBA | undefined) => base && blendToward(base, state === "cursor" ? ink : blue, state === "cursor" ? 0.06 : 0.16)
    return { same: tint(ground.same), add: tint(ground.add), remove: tint(ground.remove) }
  }
  const rows = { plain: ground, cursor: lift("cursor"), span: lift("span") }
  return {
    syntax, text, word,
    number: few ? theme.textMuted : muted, numberActive: text.same,
    bar: few ? theme.primary : blue, cut: few ? theme.textMuted : muted,
    sign: text,
    row: (change: LineRow["change"], state: RowState) => rows[state][change],
    gutter: { same: undefined, add: fill("#1c452b", "#aceebb"), remove: fill("#59272a", "#ffcecb") },
    hunk: fill("#131f2e", "#ddf4ff"), expand: fill("#10316a", "#b6e3ff"),
    header: fill("#161b22", "#f6f8fa") ?? theme.backgroundElement,
    border: few ? theme.border : color("#58616d", "#8c959f"),
    button: fill("#252d36", "#eaeef2"),
    added: few ? theme.diffAdded : color("#56d364", "#116329"),
    removed: few ? theme.diffRemoved : color("#ff7b72", "#a40e26"),
  }
}

export type ReviewPalette = ReturnType<typeof reviewPalette>
