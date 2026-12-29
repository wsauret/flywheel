import type { RGBA } from "@opentui/core"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { ROW_MARK_GLYPHS, stopMark } from "../../../protocol/client/session/row-marks.js"
import type { NeedsYou } from "../../../protocol/client/session/needs-you.js"

/** Tabs share the list's question and stop glyphs and add the unread dot. */
export const MARK_GLYPHS = { ...ROW_MARK_GLYPHS, unread: "•" } as const satisfies { readonly [mark in ChatMark]: string }

/** The colour of each chat mark. A question takes the warning colour, an
 *  error stop the colour of error rows, a stop the info colour, and unread
 *  messages the accent, which only the mark itself carries. */
export function markColor(theme: TuiTheme, mark: ChatMark): RGBA {
  switch (mark) {
    case "question": return theme.warning
    case "stopped": return theme.info
    case "failed": return theme.error
    case "unread": return theme.accent
  }
}

/** The mark that a chat's tab carries: it waits on a
 *  question, it stopped for the person with a final message, it stopped on
 *  an error or a refusal, or its agent still works and wrote messages that
 *  the person has not read (PI-INTERACTION-184, PI-INTERACTION-186,
 *  PI-INTERACTION-188). */
export type ChatMark = "question" | "stopped" | "failed" | "unread"

/** The mark of each chat that has one, derived from the shared selector. */
export function chatMarks(needsYou: NeedsYou): ReadonlyMap<string, ChatMark> {
  const marks = new Map<string, ChatMark>()
  for (const row of needsYou.rows) {
    marks.set(row.sessionId, row.kind === "question" ? "question" : stopMark(row.stopped))
  }
  for (const sessionId of needsYou.unread) marks.set(sessionId, "unread")
  return marks
}
