/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { createMemo, For, Index, Match, Show, Switch, type Accessor, type JSX } from "solid-js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { formatCostSplit } from "../../../protocol/client/format.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import { AttachmentImagesProvider, useAttachmentImages } from "../../context/attachment-images.js"
import { TranscriptPlaceProvider } from "../../context/navigation.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { HINT_SEPARATOR, wrapHintRows, wrapHints } from "../../terminal/hint-lines.js"
import { displayWidth, wrapToWidth } from "../../terminal/text.js"
import { chatDiffStats, chatName, chatUsage, commandRowText, diffLabels } from "./picker-helpers.js"
import { projectFailure, projectStateWords } from "./picker-rows.js"
import type { PickerCorruptRow, PickerRow, PreviewedSessionList } from "./picker-types.js"
import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { ProjectFactsPane } from "./project-facts-pane.js"
import { SessionPreviewPane } from "./session-preview-pane.js"
import { mayHaveEnded } from "./waiting-chats.js"
import { useSessionPreview, type PreviewSubject, type SessionPreviewReader } from "./use-session-preview.js"

interface SessionReadingPaneProps {
  readonly list: PreviewedSessionList
  readonly row: PickerRow
  /** The id of the project in front. */
  readonly frontProject: string
  readonly width: number
  readonly height: number
  /** Whether the pane gives up the lines that it can, as in a short terminal. */
  readonly compact: boolean
  readonly showThinking: boolean
  readonly diffColors: Accessor<DiffColorMode>
  /** Follows a link in a project whose chat is in front. */
  readonly onFollowLink: (project: string, uri: string) => void
}

const FRAME_INSET = 6
/** The columns beside a transcript, and the blank lines under it and under a
 *  message box, as a chat in front has them. A chat that Enter opens then
 *  takes the place of its preview without a move. */
const TRANSCRIPT_LEFT = 3
const TRANSCRIPT_RIGHT = 1
const BLANK_UNDER_TRANSCRIPT = 1
const BLANK_UNDER_FRAME = 1
const KEY_SEPARATOR = ", "

/** The chat under the cursor in the place of a chat, to read only
 *  (PI-INTERACTION-282). Where the message box would be, a frame says which
 *  chat it is and what the two keys do, so that nobody writes to it. */
export function SessionReadingPane(props: SessionReadingPaneProps): JSX.Element {
  const { theme } = useTheme()
  const images = useAttachmentImages()
  const chat = createMemo(() => props.row.kind === "session" || props.row.kind === "found" ? props.row : undefined)
  const subject = createMemo<(PreviewSubject & { readonly project: string }) | undefined>(() => {
    const row = chat()
    const client = row && projectFailure(row.project) === undefined ? props.list.previewClient(row.project) : undefined
    return row && client && { id: row.id, sessionId: row.chat.id, project: row.project.id, client }
  })
  const textWidth = () => Math.max(1, props.width - FRAME_INSET)
  const title = createMemo(() => wrapToWidth(rowTitle(props.row), textWidth()))
  /** The lines that the chat changed, which the list leaves out. */
  const counts = createMemo(() => {
    const row = chat()
    const diff = row && chatDiffStats(row)
    return diff ? diffLabels(diff) : []
  })
  const countsText = () => counts().map(({ text }) => text).join(" ")
  const FactLine = (line: { readonly text: string }) => {
    const split = () => countsText() !== "" && line.text.endsWith(countsText()) ? line.text.length - countsText().length : line.text.length
    return <>{line.text.slice(0, split())}<For each={split() < line.text.length ? counts() : []}>{({ text, tone }, index) => <>{index() ? " " : ""}<span style={{ fg: theme[tone] }}>{text}</span></>}</For></>
  }
  const facts = createMemo(() => {
    const row = chat()
    if (row === undefined) return ""
    const usage = chatUsage(row)
    const readings = usage ? usageReadings(usage) : row.catalog ? "" : projectStateWords(row.project.state) ?? ""
    return [readings, countsText()].filter(Boolean).join(HINT_SEPARATOR)
  })
  /** The readings and the keys, each whole: one that does not fit goes on in the next line (PI-INTERACTION-192). */
  const factLines = createMemo(() => props.compact && facts() === "" ? [] : wrapHintRows([facts()], textWidth()))
  const keys = () => rowKeys(props.row)
  const keyLines = createMemo(() => wrapHints(keys().split(KEY_SEPARATOR), textWidth(), KEY_SEPARATOR))
  /** A short terminal gives both one line where they fit in it. */
  const oneLine = () => props.compact && displayWidth([keys(), facts()].filter(Boolean).join(HINT_SEPARATOR)) <= textWidth()
  const frameRows = () => 2 + title().length + (oneLine() ? 1 : factLines().length + keyLines().length)
  const bodyWidth = () => Math.max(1, props.width - TRANSCRIPT_LEFT - TRANSCRIPT_RIGHT)
  const bodyRows = () => Math.max(1, props.height - frameRows() - (props.compact ? 0 : BLANK_UNDER_TRANSCRIPT + BLANK_UNDER_FRAME))
  let reader: SessionPreviewReader | undefined
  const preview = useSessionPreview(subject, bodyRows, undefined, () => reader)
  const place = () => props.row.kind === "retry" || props.row.kind === "add" || props.row.kind === "offer" ? ADD_PROJECT_COPY.action : ["Preview", rowProject(props.row), preview().status === "unavailable" ? preview().blocks.length ? "out of date" : "unavailable" : undefined].filter(Boolean).join(" · ")
  function openShown(open: () => void): void {
    const row = chat()
    if (row) props.list.openFromPreview(row, open)
  }
  return (
    <AttachmentImagesProvider value={{ ...images, visible: () => true }}>
    <box width={props.width} height={props.height} flexDirection="column">
      <box flexGrow={1} flexBasis={0} minHeight={0} paddingLeft={TRANSCRIPT_LEFT} paddingRight={TRANSCRIPT_RIGHT} overflow="hidden">
        <Switch>
          <Match when={subject()}>{(shown) => (
            <TranscriptPlaceProvider value={openShown}>
              <SessionPreviewPane subject={shown().id} preview={preview()} project={shown().project} foreign={shown().project !== props.frontProject} width={bodyWidth()} height={bodyRows()}
                onReader={(value) => { reader = value }} showThinking={props.showThinking} diffColors={props.diffColors} onFollowLink={props.onFollowLink} />
            </TranscriptPlaceProvider>
          )}</Match>
          <Match when={props.row.kind === "corrupt" ? props.row : undefined}>{(row) => <CorruptSessionPane row={row()} />}</Match>
          <Match when={props.row.kind !== "header" && props.row.kind !== "note" && props.row.kind !== "corrupt" ? props.row : undefined}>
            {(row) => <ProjectFactsPane row={row()} now={props.list.pickerNow()} width={bodyWidth()} height={bodyRows()} />}
          </Match>
        </Switch>
      </box>
      <box flexShrink={0} height={frameRows()} marginBottom={props.compact ? 0 : BLANK_UNDER_FRAME} flexDirection="column" border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary}
        title={` ${place()} `} paddingLeft={2} paddingRight={2}>
        <text fg={theme.text} attributes={BOLD} wrapMode="none" overflow="hidden">{title().join("\n")}</text>
        <Show when={oneLine()} fallback={<>
          <Show when={factLines().length > 0}><text flexShrink={0} height={factLines().length} fg={theme.textMuted} wrapMode="none" overflow="hidden"><Index each={factLines()}>{(line, index) => <>{index ? "\n" : ""}<FactLine text={line()} /></>}</Index></text></Show>
          <text flexShrink={0} height={keyLines().length} fg={theme.primary} wrapMode="none" overflow="hidden">{keyLines().join("\n")}</text>
        </>}>
          <text fg={theme.textMuted} wrapMode="none" overflow="hidden"><span style={{ fg: theme.primary }}>{keys()}</span>{facts() && HINT_SEPARATOR}<FactLine text={facts()} /></text>
        </Show>
      </box>
    </box>
    </AttachmentImagesProvider>
  )
}

function rowTitle(row: PickerRow): string {
  switch (row.kind) {
    case "session":
    case "found": return chatName(row.chat)
    case "corrupt": return row.sessionId
    case "new":
    case "more":
    case "waiting":
    case "search": return commandRowText(row)
    case "retry": return ADD_PROJECT_COPY.retry
    case "add": return "Work in another folder"
    case "offer": return row.row.name
    default: return ""
  }
}

function rowProject(row: PickerRow): string | undefined {
  return "project" in row ? row.project.label : undefined
}

function rowKeys(row: PickerRow): string {
  const escape = "esc to close"
  switch (row.kind) {
    case "corrupt": return escape
    case "new": return `enter to start a session, ${escape}`
    case "more": return `enter to view all, ${escape}`
    case "search": return `enter to search, ${escape}`
    case "retry": return `enter to try again, ${escape}`
    case "add": return `enter to choose a folder, ${escape}`
    case "offer": return row.opening ? escape : `enter to ${row.row.offer.completion ? "complete the path" : row.row.offer.kind === "listed" ? "start a session" : "add"}, ${escape}`
    case "waiting": return mayHaveEnded(row.project) ? `enter to join the sessions, ${escape}` : escape
    default: return `enter to open, ${escape}`
  }
}

/** What a chat used, in the readings of the statistics line. */
function usageReadings(usage: NonNullable<AccountFeedChat["usage"]>): string {
  const context = Math.min(100, Math.round(usage.contextPercent))
  const readings = [
    context > 0 ? `${context}% context` : "",
    formatCostSplit(usage.totalCost, usage.totalBilledCost),
    usage.priceUnavailable ? "price unavailable" : "",
  ].filter(Boolean)
  if (readings.length && usage.totalsUpdating) readings.push("totals updating")
  return readings.join(HINT_SEPARATOR)
}

/** The place of a chat whose metadata cannot be read. */
function CorruptSessionPane(props: { readonly row: PickerCorruptRow }): JSX.Element {
  const { theme } = useTheme()
  return (
    <box flexDirection="column">
      <text fg={theme.error} overflow="hidden" wrapMode="none">Unreadable Session</text>
      <box paddingTop={1}>
        <text fg={theme.textMuted} wrapMode="word">{`This session's saved data can't be read: ${props.row.reason}`}</text>
      </box>
      <box paddingTop={1}>
        <text fg={theme.text} wrapMode="word">Press ctrl+d twice to delete this unreadable session.</text>
      </box>
    </box>
  )
}
