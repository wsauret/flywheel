/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { createMemo, Index, type JSX } from "solid-js"
import { truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import { formatTimeAgo } from "../../../protocol/client/format.js"
import { stopWords } from "../../../protocol/client/session/row-marks.js"
import { chatName } from "./picker-helpers.js"
import { heldProjectEnterFact, projectFailure, projectStateWords } from "./picker-rows.js"
import { waitingChatsFacts } from "./waiting-chats.js"
import type { PickerChatRow, PickerCommandRow } from "./picker-types.js"

type FactsRow = PickerChatRow | PickerCommandRow

/** `long` marks a text that keeps its lines in a short pane, where it is the last. */
interface Fact {
  readonly text: string
  readonly color: "text" | "textMuted" | "error"
  readonly long?: true
}

/** The pane of a row that shows no messages: the project and its state, what
 *  the account feed knows of the chat, and what Enter does. It reads nothing,
 *  so it starts no project (PI-INTERACTION-243). The long texts come last, so
 *  a pane that is too short cuts only them: it has no blank lines and gives
 *  each other fact one line. */
export function ProjectFactsPane(props: { readonly row: FactsRow; readonly now: number; readonly width: number; readonly height: number }): JSX.Element {
  const { theme } = useTheme()
  const wrappedLines = useWrappedLineCount()
  const textWidth = () => Math.max(1, props.width)
  const place = createMemo(() => props.row.kind === "search" ? [] : [
    [props.row.project.label, projectStateWords(props.row.project.state)].filter(Boolean).join(" · "),
    props.row.project.root,
  ])
  const facts = createMemo(() => rowFacts(props.row, props.now))
  const spaced = createMemo(() => {
    const width = textWidth()
    return facts().reduce((lines, fact) => lines + 1 + wrappedLines(fact.text, width), place().length) <= props.height
  })
  return (
    <box width={props.width} height={props.height} flexDirection="column" overflow="hidden">
      <Index each={place()}>{(line) => <text flexShrink={0} fg={theme.textMuted} overflow="hidden" wrapMode="none">{line()}</text>}</Index>
      <Index each={facts()}>{(fact) => (
        <box flexShrink={0} paddingTop={spaced() ? 1 : 0}>
          <text fg={theme[fact().color]} wrapMode="word">{spaced() || fact().long ? fact().text : truncateToWidth(fact().text, textWidth(), "…")}</text>
        </box>
      )}</Index>
    </box>
  )
}

function rowFacts(row: FactsRow, now: number): readonly Fact[] {
  if (row.kind === "waiting") return waitingChatsFacts(row.project)
  const enter: Fact = { text: enterFact(row), color: "textMuted" }
  if (row.kind === "search") return [{ ...enter, long: true }]
  const failure = projectFailure(row.project)
  const why: readonly Fact[] = failure === undefined ? [] : [{ text: failure, color: "error", long: true }]
  if (row.kind !== "session" && row.kind !== "found") return [enter, ...why]
  const { chat } = row
  const time = formatTimeAgo(row.lastActiveAt, now)
  const stopped = chat.stopped && stopWords(chat.stopped)
  return [
    { text: chatName(chat), color: "text" },
    { text: `Last active ${time}${/^\d/.test(time) ? " ago" : ""}`, color: "text" },
    enter,
    ...why,
    ...(chat.question ? [{ text: `Waits for your answer${chat.question.line ? `: ${chat.question.line}` : ""}`, color: "text", long: true } as const] : []),
    ...(stopped ? [{ text: `Stopped with: ${stopped}`, color: "text", long: true } as const] : []),
  ]
}

function enterFact(row: Exclude<FactsRow, { readonly kind: "waiting" }>): string {
  if (row.kind === "search") return `Also searches the messages of ${row.projects.map((project) => project.label).join(", ")} until you close this list. A project that is asleep starts.`
  const { label, state } = row.project
  if (row.kind === "more") return `Shows all sessions of ${label}.`
  if (state.kind === "held") return heldProjectEnterFact(label, state.by)
  return row.kind === "new" ? `Starts a session in ${label}.` : `Opening this session starts ${label}.`
}
