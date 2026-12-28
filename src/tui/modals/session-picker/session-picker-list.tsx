/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useTickPool } from "@tui/context/tick-pool-context"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { displayWidth } from "@tui/terminal/text.js"
import { HINT_SEPARATOR, wrapHintRows, wrapHints } from "@tui/terminal/hint-lines.js"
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
import { SHORT_TITLE_MAX_CHARS } from "../../../protocol/runtime/app-service-types.js"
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
 *  input + padding (2), the rename fields (3), the capped count (1), the
 *  padding above the footer (1), and the footer lines. */
function listChromeRows(width: number, renaming: boolean, capped: boolean): number {
  return 3 + (renaming ? 3 : 0) + (capped ? 1 : 0) + footerLayout(width).lines
}

/** The height a list `width` columns wide needs to show its chrome, every
 *  footer line, and one row. A smaller pane would cut the footer. */
export function sessionListMinHeight(width: number, renaming: boolean, capped: boolean): number {
  return listChromeRows(width, renaming, capped) + 1
}

export function SessionPickerList(props: SessionPickerListProps): JSX.Element {
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()

  // The working-session blink dot shares the app-wide tick pool instead of a
  // modal-lifetime interval; the tick only runs while a working row is visible.
  const anyWorking = createMemo(() =>
    props.result.rows.some((row) => (row.kind === "session" || row.kind === "found") && isWorkingStatus(props.statusView(row.session.id))))
  // eslint-disable-next-line solid/reactivity -- createSharedTick stores and reads the accessor inside its returned reactive tick
  const blinkTick = useTickPool().createSharedTick(700, anyWorking)
  const blinkOn = () => blinkTick() % 2 === 0

  const footerRows = createMemo((): readonly string[] => {
    const { lines } = footerLayout(props.rowWidth)
    const pad = (rows: readonly string[]) => [...rows, ...Array.from({ length: lines - rows.length }, () => "")]
    if (props.actions.length === 0) return pad(wrapHintRows([footerHint()], props.rowWidth))
    const selected = props.result.rows[props.cursor]
    const listKeys = selected?.kind === "corrupt" ? [SESSION_LIST_KEYS.close] : [SESSION_LIST_KEYS.open, SESSION_LIST_KEYS.close]
    return pad(hintRows([...props.actions, ...listKeys], props.rowWidth))
  })

  const viewportHeight = createMemo(() =>
    Math.max(1, props.height - listChromeRows(props.rowWidth, props.renaming, props.result.capped)))

  /** The first line of each row; a row found by its messages takes more than one. */
  const rowStarts = createMemo(() => {
    let line = 0
    return props.result.rows.map((row) => { const start = line; line += pickerRowLines(row); return start })
  })

  function syncCursorScroll(scrollbox: ScrollBoxRenderable): boolean {
    const cursor = props.cursor
    const maxH = viewportHeight()
    const cursorRow = props.result.rows[cursor]
    if (cursorRow === undefined || maxH <= 0) return false
    const top = scrollbox.scrollTop
    const bottom = top + maxH - 1
    const cursorBottom = (rowStarts()[cursor] ?? 0) + pickerRowLines(cursorRow) - 1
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
    layout: () => [props.result.rows, viewportHeight()],
    // One key per line, so the reader's anchor survives rows of more than one line.
    fixedKeys: () => props.result.rows.flatMap((row) => Array.from({ length: pickerRowLines(row) }, (_, line) => line === 0 ? pickerIdentity(row) : `${pickerIdentity(row)}:${line}`)),
    selectedKey: () => {
      const row = props.result.rows[props.cursor]
      return row === undefined ? undefined : pickerIdentity(row)
    },
    elements: () => [],
    reveal: syncCursorScroll,
  })



  function footerHint(): string {
    if (props.renaming) return SESSION_CONTROL_COPY[0]
    return props.result.rows.length === 0 ? SESSION_CONTROL_COPY[1] : SESSION_CONTROL_COPY[2]
  }

  return (
    <>
      <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexDirection="column">
        <Show when={props.renaming}>
          <box flexDirection="column">
            <text fg={props.theme.textMuted}>{`Tab title (${SHORT_TITLE_MAX_CHARS} characters)`}</text>
            <ControlledTextField
              presentation={props.renamePresentation("shortTitle")}
              focused={props.renameField === "shortTitle"}
              selectionForeground={props.theme.selectionForeground}
              selectionBackground={props.theme.selectionBackground}
              placeholder="Tab title"
              width={Math.max(1, props.rowWidth - 4)}
              textColor={props.theme.text}
              placeholderColor={props.theme.textMuted}
            />
            <text fg={props.theme.textMuted}>Description</text>
          </box>
        </Show>
        <ControlledTextField
          presentation={props.renaming ? props.renamePresentation("title") : props.inputPresentation}
          focused={!props.renaming || props.renameField === "title"}
          selectionForeground={props.theme.selectionForeground}
          selectionBackground={props.theme.selectionBackground}
          placeholder={props.renaming ? "Description" : props.inputPlaceholder}
          width={Math.max(1, props.rowWidth - 4)}
          textColor={props.theme.text}
          placeholderColor={props.theme.textMuted}
        />
      </box>
      <Show when={props.result.rows.length === 0}>
        <box paddingTop={1} paddingBottom={1} paddingLeft={2}>
          <text fg={props.theme.textMuted}>{props.result.searchingMessages ? "Searching messages..." : "No results found"}</text>
        </box>
      </Show>
      <Show when={props.result.rows.length > 0}>
        <scrollbox
          ref={(el: ScrollBoxRenderable) => { setScrollboxRef(el) }}
          maxHeight={viewportHeight()}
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
                blinkOn={blinkOn()}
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
      <box paddingTop={1}><ModalFooter rows={footerRows()} width={props.rowWidth} /></box>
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
  blinkOn: boolean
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
            blinkOn={props.blinkOn}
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
  SESSION_ROW_KEYS.delete, SESSION_ROW_KEYS.rename, SESSION_ROW_KEYS.copyId, SESSION_ROW_KEYS.interrupt,
  SESSION_ROW_KEYS.markUnread, SESSION_ROW_KEYS.closeChat, SESSION_LIST_KEYS.open, SESSION_LIST_KEYS.close,
]

/** The label kind and footer height at `width` columns. The widest hints
 *  and the fallback hints decide both, so moving the cursor between rows or
 *  starting a rename changes only the hint text, never the footer height or
 *  the list viewport (PI-INTERACTION-062). */
function footerLayout(width: number) {
  const fullLabels = displayWidth(fullHintLine(WIDEST_HINTS)) <= width
  const actionLines = fullLabels ? 1 : shortHintRows(WIDEST_HINTS, width).length
  return { fullLabels, lines: Math.max(actionLines, ...SESSION_CONTROL_COPY.map((row) => wrapHintRows([row], width).length)) }
}

/** Every hint, each whole, in the order given (PI-INTERACTION-190). The
 *  full labels take one line when the widest hints fit in `width` columns.
 *  Otherwise the short labels fill each line in turn and wrap at a hint
 *  boundary, so a narrow list takes more footer lines and never loses a hint. */
function hintRows(hints: readonly SessionListKey[], width: number): string[] {
  return footerLayout(width).fullLabels ? [fullHintLine(hints)] : shortHintRows(hints, width)
}

function fullHintLine(hints: readonly SessionListKey[]): string {
  return hints.map((hint) => `${hint.key} ${hint.label.toLowerCase()}`).join(HINT_SEPARATOR)
}

function shortHintRows(hints: readonly SessionListKey[], width: number): string[] {
  return wrapHints(hints.map(({ key, label, shortLabel }) => `${key} ${(shortLabel ?? label).toLowerCase()}`), width)
}

function selectableRowCount(rows: readonly PickerRow[]): number {
  return rows.filter((row) => row.kind !== "header" && row.kind !== "found").length
}

function pickerIdentity(row: PickerRow): string {
  return row.kind === "session" || row.kind === "found" ? row.session.id : row.kind === "corrupt" ? row.sessionId : row.id
}
