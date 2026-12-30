/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { createMemo, Index, type JSX } from "solid-js"
import { HIDDEN } from "../../terminal/text-attributes.js"
import { truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { formatTimeAgo } from "../../../protocol/client/format.js"
import { stopWords } from "../../../protocol/client/session/row-marks.js"
import { chatName } from "./picker-helpers.js"
import { heldProjectEnterFact, projectFailure, projectStateWords } from "./picker-rows.js"
import { waitingChatsFacts } from "./waiting-chats.js"
import type { PickerChatRow, PickerCommandRow, PickerOfferRow } from "./picker-types.js"

type FactsRow = PickerChatRow | PickerCommandRow

/** `long` marks a text that keeps its lines in a short pane, where it is the last. */
interface Fact {
  readonly text: string
  readonly color: "text" | "textMuted" | "error"
  readonly long?: true
  /** It says what Enter does on an offer. It keeps its cells but does not show while the offer waits. */
  readonly enter?: true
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
  const place = createMemo(() => props.row.kind === "retry" || props.row.kind === "search" || props.row.kind === "add" ? [] : props.row.kind === "offer" ? [props.row.row.offer.folder ?? props.row.row.name] : [
    [props.row.project.label, projectStateWords(props.row.project.state)].filter(Boolean).join(" · "),
    props.row.project.root,
  ])
  const waits = () => props.row.kind === "offer" && props.row.waits === true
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
          <text fg={theme[fact().color]} attributes={fact().enter && waits() ? HIDDEN : undefined} wrapMode="word">{spaced() || fact().long ? fact().text : truncateToWidth(fact().text, textWidth(), "…")}</text>
        </box>
      )}</Index>
    </box>
  )
}

function rowFacts(row: FactsRow, now: number): readonly Fact[] {
  if (row.kind === "waiting") return waitingChatsFacts(row.project)
  if (row.kind === "retry") return [{ text: row.id === "read" ? ADD_PROJECT_COPY.unreadable : `Could not read ${row.what}.`, color: "error" }]
  if (row.kind === "add") return [{ text: ADD_PROJECT_FACTS.what, color: "text", long: true }, { text: ADD_PROJECT_FACTS.how, color: "textMuted", long: true }]
  if (row.kind === "offer") return offerFacts(row)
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

const ADD_PROJECT_FACTS = {
  what: "A project is a folder that Flywheel works in. Each one keeps its own sessions, and this list shows them all.",
  how: "Enter shows the folders of this computer that you can add.",
} as const

function offerFacts({ row, opening, problem }: PickerOfferRow): readonly Fact[] {
  if (opening) return [{ text: `Opening ${row.name}…`, color: "text" }]
  if (problem !== undefined) return [{ text: problem, color: "error", long: true }]
  const { offer } = row
  if (offer.completion) return [{ text: "Enter completes the path to this folder.", color: "textMuted", enter: true }]
  if (offer.heldBy !== undefined) return [{ text: `${row.detail}. It cannot open here until you close it there.`, color: "text", long: true }]
  switch (offer.kind) {
    case "used": return [{ text: `You used ${row.name} before.`, color: "text" }, { text: "Enter puts it in your list with its earlier sessions and starts a new one.", color: "textMuted", long: true, enter: true }]
    case "listed": return [{ text: `${row.name} is in your list.`, color: "text" }, { text: "Enter starts a session in it.", color: "textMuted", long: true, enter: true }]
    default: return [{ text: `Flywheel has not worked in ${row.name} yet.`, color: "text" }, { text: "Enter makes it a project, puts it in your list, and starts a session.", color: "textMuted", long: true, enter: true }]
  }
}

function enterFact(row: Exclude<FactsRow, { readonly kind: "waiting" | "retry" | "add" | "offer" }>): string {
  if (row.kind === "search") return `Also searches the messages of ${row.projects.map((project) => project.label).join(", ")} until you close this list. A project that is asleep starts.`
  const { label, state } = row.project
  if (row.kind === "more") return `Shows all sessions of ${label}.`
  if (state.kind === "held") return heldProjectEnterFact(label, state.by)
  return row.kind === "new" ? `Starts a session in ${label}.` : `Opening this session starts ${label}.`
}
