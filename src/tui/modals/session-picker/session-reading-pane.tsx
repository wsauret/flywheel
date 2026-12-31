/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { createEffect, createMemo, For, Index, Match, onCleanup, Show, Switch, type Accessor, type JSX } from "solid-js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { formatCostSplit } from "../../../protocol/client/format.js"
import { currentOf, newerOf, offersRetry, standsIn } from "../../../protocol/runtime/reading.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import { AttachmentImagesProvider, useAttachmentImages } from "../../context/attachment-images.js"
import { TranscriptPlaceProvider } from "../../context/navigation.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { HINT_SEPARATOR, wrapHintRows, wrapHints } from "../../terminal/hint-lines.js"
import { displayWidth, truncateToWidth, wrapToWidth } from "../../terminal/text.js"
import { chatDiffStats, chatName, chatUsage, commandRowText, diffLabels } from "./picker-helpers.js"
import { projectFailure, projectStateWords } from "./picker-rows.js"
import type { PickerChatRow, PickerCommandRow, PickerCorruptRow, PickerOfferRow, PickerRow, PreviewedSessionList } from "./picker-types.js"
import { readingFailure } from "../../components/modal/reading-view.js"
import { SESSION_LIST_KEYS } from "../../terminal/keymap/session-list-keys.js"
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
  /** Hears the id of `row` while the pane shows that chat's own messages, else undefined. */
  readonly onMessagesOf: (row: string | undefined) => void
}

/** What the pane draws: a row, and whether its messages or the facts of its project show. */
interface ShownRow {
  readonly row: PickerRow
  readonly messages: boolean
}

const FRAME_INSET = 6
/** The columns of the top border that its words leave free. */
const BORDER_WORDS_INSET = 6
/** The columns beside a transcript, and the blank lines under it and under a
 *  message box, as a chat in front has them. A chat that Enter opens then
 *  takes the place of its preview without a move. */
const TRANSCRIPT_LEFT = 3
const TRANSCRIPT_RIGHT = 1
const BLANK_UNDER_TRANSCRIPT = 1
const BLANK_UNDER_FRAME = 1
const KEY_SEPARATOR = ", "
const ESCAPE_WORDS = "esc to close"
/** The longest words of an offered folder. */
const OFFER_ROOM = ["enter to complete the path", ESCAPE_WORDS]
/** The least columns that say which chat Enter opens. In a narrower frame only the border says it. */
const LEAST_NAME_CELLS = 4

/** The chat under the cursor in the place of a chat, to read only
 *  (PI-INTERACTION-282). Where the message box would be, a frame says which
 *  chat it is and what the two keys do, so that nobody writes to it. While the
 *  messages of that chat are read, the pane stays whole at the row before, and
 *  the frame also says which chat opens (PI-INTERACTION-298). A failure of
 *  those messages offers a key of the list, which reads them again. */
export function SessionReadingPane(props: SessionReadingPaneProps): JSX.Element {
  const { theme } = useTheme()
  const images = useAttachmentImages()
  const subject = createMemo<PreviewSubject | undefined>(() => {
    const row = chatOf(props.row)
    return row && { id: row.id, sessionId: row.chat.id, client: projectFailure(row.project) === undefined ? props.list.previewClient(row.project) : undefined }
  })
  let reader: SessionPreviewReader | undefined
  const preview = useSessionPreview(subject, () => bodyRows(), undefined, () => reader)
  const waits = () => preview.held().kind === "reading" || preview.held().kind === "delayed"
  const shown = createMemo<ShownRow>((before) => {
    if (before === undefined || !(standsIn(preview.held()) || (waits() && !before.messages))) return { row: props.row, messages: preview.held().kind !== "idle" }
    return before.row.id === props.row.id ? { ...before, row: props.row } : before
  })
  const chat = createMemo(() => chatOf(shown().row))
  createEffect(() => { props.onMessagesOf(currentOf(preview.held())?.scope) })
  const offersReread = createMemo(() => offersRetry(preview.held()))
  createEffect(() => { props.list.onPreviewRetry(offersReread() ? () => { void preview.refresh() } : undefined) })
  onCleanup(() => { props.onMessagesOf(undefined); props.list.onPreviewRetry(undefined) })
  const textWidth = () => Math.max(1, props.width - FRAME_INSET)
  const title = createMemo(() => wrapToWidth(rowTitle(shown().row), textWidth()))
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
  /** The key words that take the frame's lines: the longer ones of the row on screen and the highlighted row. So the
   *  frame keeps its height while the one stands in for the other. */
  const roomKeys = createMemo(() => {
    const [own, held] = [roomOf(props.row), roomOf(shown().row)]
    return keysWidth(held) > keysWidth(own) ? held : own
  })
  const withFacts = (words: readonly string[]) => [words.join(KEY_SEPARATOR), facts()].filter(Boolean).join(HINT_SEPARATOR)
  /** A short terminal gives both one line where they fit in it. */
  const oneLine = () => props.compact && displayWidth(withFacts(roomKeys())) <= textWidth()
  const keyRows = createMemo(() => wrapHints(roomKeys(), textWidth(), KEY_SEPARATOR).length)
  /** What the keys do now. Enter acts on the highlighted row, so it names that chat under the title of another row, and
   *  it does nothing on a row that waits, except for a typed path that it checks. */
  const keys = createMemo((): readonly string[] => {
    if ("waits" in props.row && props.row.waits) return props.row.kind === "offer" && props.row.checks ? ["enter to check the folder", ESCAPE_WORDS] : [ESCAPE_WORDS]
    const own = rowKeys(props.row)
    const opens = chatOf(props.row)
    const [enter, ...others] = own
    if (opens === undefined || enter === undefined || shown().row.id === opens.id) return own
    const beside = oneLine() ? withFacts(own) : keysWidth(own) <= textWidth() ? own.join(KEY_SEPARATOR) : enter
    const room = textWidth() - displayWidth(beside) - 1
    return room < LEAST_NAME_CELLS ? own : [`${enter} ${truncateToWidth(rowTitle(opens), room)}`, ...others]
  })
  const keyLines = createMemo(() => wrapHints(keys(), textWidth(), KEY_SEPARATOR))
  const frameRows = () => 2 + title().length + (oneLine() ? 1 : factLines().length + keyRows())
  const bodyWidth = () => Math.max(1, props.width - TRANSCRIPT_LEFT - TRANSCRIPT_RIGHT)
  const bodyRows = () => Math.max(1, props.height - frameRows() - (props.compact ? 0 : BLANK_UNDER_TRANSCRIPT + BLANK_UNDER_FRAME))
  const placeWidth = () => Math.max(1, props.width - BORDER_WORDS_INSET)
  const placeName = createMemo(() => {
    const { row } = shown()
    if ((row.kind === "retry" || row.kind === "reading") && row.id !== "read") return "Message search"
    return (row.kind === "retry" || row.kind === "add" || row.kind === "offer" ? [ADD_PROJECT_COPY.action] : ["Preview", rowProject(row)]).filter(Boolean).join(HINT_SEPARATOR)
  })
  /** The reason and the key of a reread that failed keep two thirds of the border, however long the name is. */
  const failedNameWidth = () => Math.min(displayWidth(placeName()), Math.floor(placeWidth() / 3))
  const failure = () => readingFailure({ of: preview.held(), what: "the messages", retryHotkey: SESSION_LIST_KEYS.retryPreview.key },
    placeWidth() - failedNameWidth() - displayWidth(HINT_SEPARATOR))
  /** What the frame says of the content beside its name. */
  const currency = () => {
    if (shown().row.id !== props.row.id) return `opening ${rowTitle(props.row)}`
    if (preview.held().kind === "failed") return "unavailable"
    const newer = shown().messages ? newerOf(preview.held()) : waits() ? preview.held() : undefined
    return newer && (newer.kind === "reading" ? "updating" : "out of date")
  }
  const place = () => newerOf(preview.held())?.kind === "failed"
    ? [truncateToWidth(placeName(), failedNameWidth()), failure()].join(HINT_SEPARATOR)
    : truncateToWidth([placeName(), currency()].filter(Boolean).join(HINT_SEPARATOR), placeWidth())
  /** Opens the chat from its own messages. A press does nothing on the messages of the chat before, or while the row
   *  answers an earlier search than the typed one. */
  function openShown(open: () => void): void {
    const row = chat()
    if (row && !row.waits && currentOf(preview.held())?.scope === row.id) props.list.openFromPreview(row, open)
  }
  return (
    <AttachmentImagesProvider value={{ ...images, visible: () => true }}>
    <box width={props.width} height={props.height} flexDirection="column">
      <box flexGrow={1} flexBasis={0} minHeight={0} paddingLeft={TRANSCRIPT_LEFT} paddingRight={TRANSCRIPT_RIGHT} overflow="hidden">
        <Switch>
          <Match when={shown().messages ? chat() : undefined}>{(row) => (
            <TranscriptPlaceProvider value={openShown}>
              <SessionPreviewPane subject={row().id} preview={preview.held()} onRetry={() => { void preview.refresh() }} project={row().project.id} foreign={row().project.id !== props.frontProject} width={bodyWidth()} height={bodyRows()}
                onReader={(value) => { reader = value }} showThinking={props.showThinking} diffColors={props.diffColors} onFollowLink={props.onFollowLink} />
            </TranscriptPlaceProvider>
          )}</Match>
          <Match when={corruptOf(shown().row)}>{(row) => <CorruptSessionPane row={row()} />}</Match>
          <Match when={factsOf(shown().row)}>
            {(row) => <ProjectFactsPane row={row()} now={props.list.pickerNow()} width={bodyWidth()} height={bodyRows()} />}
          </Match>
        </Switch>
      </box>
      <box flexShrink={0} height={frameRows()} marginBottom={props.compact ? 0 : BLANK_UNDER_FRAME} flexDirection="column" border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary}
        title={` ${place()} `} paddingLeft={2} paddingRight={2}>
        <text fg={theme.text} attributes={BOLD} wrapMode="none" overflow="hidden">{title().join("\n")}</text>
        <Show when={oneLine()} fallback={<>
          <Show when={factLines().length > 0}><text flexShrink={0} height={factLines().length} fg={theme.textMuted} wrapMode="none" overflow="hidden"><Index each={factLines()}>{(line, index) => <>{index ? "\n" : ""}<FactLine text={line()} /></>}</Index></text></Show>
          <text flexShrink={0} height={keyRows()} fg={theme.primary} wrapMode="none" overflow="hidden">{keyLines().join("\n")}</text>
        </>}>
          <text fg={theme.textMuted} wrapMode="none" overflow="hidden"><span style={{ fg: theme.primary }}>{keys().join(KEY_SEPARATOR)}</span>{facts() && HINT_SEPARATOR}<FactLine text={facts()} /></text>
        </Show>
      </box>
    </box>
    </AttachmentImagesProvider>
  )
}

function chatOf(row: PickerRow): PickerChatRow | undefined {
  return row.kind === "session" || row.kind === "found" ? row : undefined
}

function corruptOf(row: PickerRow): PickerCorruptRow | undefined {
  return row.kind === "corrupt" ? row : undefined
}

function factsOf(row: PickerRow): PickerChatRow | PickerCommandRow | undefined {
  return row.kind === "header" || row.kind === "note" || row.kind === "reading" || row.kind === "corrupt" ? undefined : row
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

/** What Enter does on a row that acts, and what Escape does, each in words. */
function rowKeys(row: PickerRow): readonly string[] {
  switch (row.kind) {
    case "reading":
    case "corrupt": return [ESCAPE_WORDS]
    case "new": return ["enter to start a session", ESCAPE_WORDS]
    case "more": return ["enter to view all", ESCAPE_WORDS]
    case "search": return ["enter to search", ESCAPE_WORDS]
    case "retry": return ["enter to try again", ESCAPE_WORDS]
    case "add": return ["enter to choose a folder", ESCAPE_WORDS]
    case "offer": return row.opening ? [ESCAPE_WORDS] : [`enter to ${offerKey(row)}`, ESCAPE_WORDS]
    case "waiting": return mayHaveEnded(row.project) ? ["enter to join the sessions", ESCAPE_WORDS] : [ESCAPE_WORDS]
    default: return ["enter to open", ESCAPE_WORDS]
  }
}

/** The key words that the frame keeps room for. An offer keeps its room while it is read again, checked or opened. */
const roomOf = (row: PickerRow): readonly string[] => row.kind === "offer" ? OFFER_ROOM : rowKeys(row)

const keysWidth = (words: readonly string[]): number => displayWidth(words.join(KEY_SEPARATOR))

/** What Enter does on an offered folder, as the footer of the list says it. */
function offerKey({ row }: PickerOfferRow): string {
  if (row.offer.completion) return "complete the path"
  return row.offer.kind === "listed" ? "start a session" : "add"
}

/** What a chat used, in the readings of the statistics line. */
function usageReadings(usage: NonNullable<AccountFeedChat["usage"]>): string {
  const context = Math.min(100, Math.round(usage.contextPercent))
  const readings = [
    context > 0 ? `${context}% of window` : "",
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
      <Show when={!props.row.waits}><box paddingTop={1}>
        <text fg={theme.text} wrapMode="word">Press ctrl+d twice to delete this unreadable session.</text>
      </box></Show>
    </box>
  )
}
