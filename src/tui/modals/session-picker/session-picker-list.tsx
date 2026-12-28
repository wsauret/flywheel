/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useSpinnerFrame } from "../../components/activity/use-spinner-frame.js"
import { truncateToWidth } from "@tui/terminal/text.js"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { wrapHintRows, wrapHints } from "@tui/terminal/hint-lines.js"
import { createMemo, createSignal, Show, type JSX } from "solid-js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import { Key } from "@solid-primitives/keyed"
import { isWorkingStatus, type StatusView } from "../../../protocol/session/status-protocol-types.js"
import { SessionPickerRow } from "./session-picker-row.js"
import type { PickerRow, SessionPickerResult } from "./picker-types.js"
import type { ChatMark } from "../../components/notices/chat-marks.js"
import { pickerRowLines } from "./picker-helpers.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { SESSION_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { TAB_TITLE_LABEL } from "../../../protocol/runtime/app-service-types.js"
import { SESSION_LIST_KEYS, SESSION_ROW_KEYS, type SessionListKey } from "../../terminal/keymap/session-list-keys.js"

interface SessionPickerListProps {
  result: SessionPickerResult
  cursor: number
  navigationRevision: number
  actions: readonly SessionListKey[]
  theme: TuiTheme
  /** Total pane height; the scroll viewport subtracts the search/footer chrome. */
  height: number
  rowWidth: number
  foregroundId?: string
  statusView: (sessionId: string) => StatusView | undefined
  chatMark: (sessionId: string) => ChatMark | undefined
  now: number
  confirmDeleteSessionId?: string
  filterQuery: string
  inputPresentation: TextEditorPresentation
  inputPlaceholder: string
  renaming: boolean
  renameField?: "title" | "shortTitle"
  renamePresentation: (field: "title" | "shortTitle") => TextEditorPresentation
  onRowClick: (rowIndex: number) => void
}

/** The lines around the scrollbox of a list `width` columns wide: search
 *  input + padding (2), the rename fields (3 or 4), the capped count (1), the
 *  padding above the footer (1), and the footer lines. */
function listChromeRows(width: number, renaming: boolean, capped: boolean): number {
  return 3 + (renaming ? width - 4 < TAB_TITLE_LABEL.length ? 4 : 3 : 0) + (capped ? 1 : 0) + footerLines(width)
}

/** The lines that groups and sessions get before a preview shares the space. */
const LIST_LINES_BEFORE_PREVIEW = 12

/** The lines that `rows` need of those that the list gets before a preview. */
export function sessionListLines(rows: readonly PickerRow[], width: number): number {
  let lines = 0
  for (const row of rows) {
    lines += pickerRowLines(row, width)
    if (lines >= LIST_LINES_BEFORE_PREVIEW) return LIST_LINES_BEFORE_PREVIEW
  }
  return lines
}

/** The height of a list pane that shows `lines` lines of groups and sessions. */
export function sessionListMinHeight(width: number, renaming: boolean, capped: boolean, lines: number): number {
  return listChromeRows(width, renaming, capped) + lines
}

export function SessionPickerList(props: SessionPickerListProps): JSX.Element {
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()

  const emptyMessage = () => {
    if (props.result.searchingMessages) return "Searching messages..."
    const query = props.filterQuery.trim()
    if (!query) return "No sessions yet"
    const prefix = 'No sessions match "'
    const room = props.rowWidth - 2 - prefix.length - 1
    return prefix + truncateToWidth(query, room, "…") + '"'
  }

  const spinner = useSpinnerFrame(() => true)
  const footerRows = createMemo((): readonly string[] => {
    if (props.renaming) return SESSION_CONTROL_COPY
    const selected = props.result.rows[props.cursor]
    const open = selected && selected.kind !== "corrupt" ? [SESSION_LIST_KEYS.open] : []
    return hintRows([...open, ...props.actions, SESSION_LIST_KEYS.close], props.rowWidth)
  })

  const viewportHeight = createMemo(() =>
    Math.max(1, props.height - listChromeRows(props.rowWidth, props.renaming, props.result.capped)))

  /** The first line of each row; a row found by its messages takes more than one. */
  const rowStarts = createMemo(() => {
    let line = 0
    return props.result.rows.map((row) => { const start = line; line += pickerRowLines(row, props.rowWidth); return start })
  })

  function syncCursorScroll(scrollbox: ScrollBoxRenderable): boolean {
    const cursor = props.cursor
    const maxH = viewportHeight()
    const cursorRow = props.result.rows[cursor]
    if (cursorRow === undefined || maxH <= 0) return false
    const top = scrollbox.scrollTop
    const bottom = top + maxH - 1
    const cursorBottom = (rowStarts()[cursor] ?? 0) + pickerRowLines(cursorRow, props.rowWidth) - 1
    // The headers above the row show with it only while the row stays in view.
    let reveal = cursor
    while (reveal > 0 && props.result.rows[reveal - 1]?.kind === "header" && cursorBottom - (rowStarts()[reveal - 1] ?? 0) < maxH) reveal--
    const revealTop = rowStarts()[reveal] ?? 0
    if (revealTop < top) scrollbox.scrollTo(revealTop)
    else if (cursorBottom > bottom) scrollbox.scrollTo(Math.max(0, cursorBottom - maxH + 1))
    return true
  }

  useListSelectionReveal({
    viewport: scrollboxRef,
    revision: () => props.navigationRevision,
    layout: () => [props.result.rows, props.rowWidth, viewportHeight()],
    // One key per line, so the reader's anchor survives rows of more than one line.
    fixedKeys: () => props.result.rows.flatMap((row) => Array.from({ length: pickerRowLines(row, props.rowWidth) }, (_, line) => line === 0 ? pickerIdentity(row) : `${pickerIdentity(row)}:${line}`)),
    selectedKey: () => {
      const row = props.result.rows[props.cursor]
      return row === undefined ? undefined : pickerIdentity(row)
    },
    elements: () => [],
    reveal: syncCursorScroll,
  })

  return (
    <>
      <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="column">
        <Show when={props.renaming}><text fg={props.theme.textMuted}>Title</text></Show>
        <ControlledTextField
          presentation={props.renaming ? props.renamePresentation("title") : props.inputPresentation}
          focused={!props.renaming || props.renameField === "title"}
          selectionForeground={props.theme.selectionForeground}
          selectionBackground={props.theme.selectionBackground}
          placeholder={props.renaming ? "Title" : props.inputPlaceholder}
          width={Math.max(1, props.rowWidth - 4)}
          textColor={props.theme.text}
          placeholderColor={props.theme.textMuted}
        />
        <Show when={props.renaming}>
          <text fg={props.theme.textMuted} wrapMode="word">{TAB_TITLE_LABEL}</text>
          <ControlledTextField
            presentation={props.renamePresentation("shortTitle")}
            focused={props.renameField === "shortTitle"}
            selectionForeground={props.theme.selectionForeground}
            selectionBackground={props.theme.selectionBackground}
            placeholder="Terminal tab title"
            width={Math.max(1, props.rowWidth - 4)}
            textColor={props.theme.text}
            placeholderColor={props.theme.textMuted}
          />
        </Show>
      </box>
      <Show when={props.result.rows.length === 0}>
        <box height={viewportHeight()} paddingLeft={2}>
          <text fg={props.theme.textMuted} wrapMode="none">{emptyMessage()}</text>
        </box>
      </Show>
      <Show when={props.result.rows.length > 0}>
        <scrollbox
          ref={(el: ScrollBoxRenderable) => { setScrollboxRef(el) }}
          height={viewportHeight()}
          scrollbarOptions={{ visible: false }}
        >
          <Key each={props.result.rows} by={pickerIdentity}>
            {(row, index) => (
              <PickerListRow
                row={row()}
                rowIndex={index()}
                cursor={props.cursor}
                theme={props.theme}
                rowWidth={props.rowWidth}
                foregroundId={props.foregroundId}
                statusView={props.statusView}
                chatMark={props.chatMark}
                now={props.now}
                spinner={spinner()}
                timeAgoWidth={props.result.timeAgoWidth}
                confirmDeleteSessionId={props.confirmDeleteSessionId}
                onRowClick={props.onRowClick}
              />
            )}
          </Key>
        </scrollbox>
      </Show>
      <Show when={props.result.capped}>
        <box paddingLeft={2}>
          <text fg={props.theme.textMuted}>
            {`${props.result.totalMatches} results (showing first ${selectableRowCount(props.result.rows)})`}
          </text>
        </box>
      </Show>
      <box paddingTop={1}><ModalFooter rows={footerRows()} align="left" lines={footerLines(props.rowWidth)} width={props.rowWidth} /></box>
    </>
  )
}

function PickerListRow(props: {
  row: PickerRow
  rowIndex: number
  cursor: number
  theme: TuiTheme
  rowWidth: number
  foregroundId?: string
  statusView: (sessionId: string) => StatusView | undefined
  chatMark: (sessionId: string) => ChatMark | undefined
  now: number
  spinner: string
  timeAgoWidth: number
  confirmDeleteSessionId?: string
  onRowClick: (rowIndex: number) => void
}): JSX.Element {
  const renderableRow = () => (props.row.kind === "header" ? undefined : props.row)
  const headerLabel = () => (props.row.kind === "header" ? props.row.label : "")

  return (
    <Show when={renderableRow()} fallback={<HeaderRow label={headerLabel()} theme={props.theme} />}>
      {(row) => {
        const working = () => {
          const current = row()
          return current.kind === "corrupt" ? false : isWorkingStatus(props.statusView(current.session.id))
        }
        const mark = () => {
          const current = row()
          return current.kind === "corrupt" ? undefined : props.chatMark(current.session.id)
        }
        return (
          <SessionPickerRow
            row={row()}
            rowIndex={props.rowIndex}
            theme={props.theme}
            rowWidth={props.rowWidth}
            selected={props.cursor === props.rowIndex}
            foregroundId={props.foregroundId}
            isWorking={working()}
            mark={mark()}
            spinner={props.spinner}
            now={props.now}
            timeAgoWidth={props.timeAgoWidth}
            confirmDeleteSessionId={props.confirmDeleteSessionId}
            onRowClick={props.onRowClick}
          />
        )
      }}
    </Show>
  )
}

function HeaderRow(props: { label: string; theme: TuiTheme }): JSX.Element {
  return (
    <box paddingRight={1}>
      <text fg={props.theme.textMuted} attributes={BOLD} overflow="hidden" wrapMode="none">
        {` ${props.label}`}
      </text>
    </box>
  )
}


/** The longest hints any row offers, in footer order. Every row's hints are
 *  a subsequence of these, each no wider, so they never take more lines. */
const WIDEST_HINTS: readonly SessionListKey[] = [
  SESSION_LIST_KEYS.open, SESSION_ROW_KEYS.rename, SESSION_ROW_KEYS.markUnread, SESSION_ROW_KEYS.copyId,
  SESSION_ROW_KEYS.interrupt, SESSION_ROW_KEYS.closeChat, SESSION_ROW_KEYS.delete, SESSION_LIST_KEYS.close,
]

function footerLines(width: number): number {
  return Math.max(hintRows(WIDEST_HINTS, width).length, wrapHintRows(SESSION_CONTROL_COPY, width).length)
}

function hintRows(hints: readonly SessionListKey[], width: number): string[] {
  return wrapHints(hints.map(({ key, label, shortLabel }) => {
    const name = width < 39 && key === SESSION_ROW_KEYS.closeChat.key ? "close" : shortLabel ?? label
    return `${key} ${name.toLowerCase()}`
  }), width)
}

function selectableRowCount(rows: readonly PickerRow[]): number {
  return rows.filter((row) => row.kind !== "header" && row.kind !== "found").length
}

function pickerIdentity(row: PickerRow): string {
  return row.kind === "session" || row.kind === "found" ? row.session.id : row.kind === "corrupt" ? row.sessionId : row.id
}
