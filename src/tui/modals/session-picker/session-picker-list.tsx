/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { useSpinnerFrame } from "../../components/activity/use-spinner-frame.js"
import { projectColor } from "../../context/theme/project-color.js"
import { useKeymap } from "@tui/context/keymap"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { displayWidth, truncateToWidth } from "@tui/terminal/text.js"
import { wrapHintRows, wrapHints } from "@tui/terminal/hint-lines.js"
import { createMemo, createSignal, onCleanup, Show, untrack, type JSX } from "solid-js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import { Key } from "@solid-primitives/keyed"
import { NEW_SESSION_LABEL, measurePickerRow, SessionPickerRow, type PickerRowLayout, type MeasuredPickerRow } from "./session-picker-row.js"
import type { DrawnSessionList, PickerRow, SelectablePickerRow, SessionPickerResult } from "./picker-types.js"
import { mayHaveEnded } from "./waiting-chats.js"
import { listedChatMark } from "../../components/notices/chat-marks.js"
import { projectNameToWidth } from "./picker-helpers.js"
import { isSelectablePickerRow } from "./picker-rows.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { SESSION_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { TAB_TITLE_LABEL } from "../../../protocol/runtime/app-service-types.js"
import { SESSION_LIST_KEYS, SESSION_ROW_KEYS, type SessionListKey } from "../../terminal/keymap/session-list-keys.js"

/** The closing mark at the end of the search field's line, with a space before it. */
const CLOSE_COLUMNS = 2
/** The columns before the text of the search field and the footer, as before a status dot. */
const LIST_MARGIN = 2

interface SessionPickerListProps {
  result: SessionPickerResult
  cursor: number
  navigationRevision: number
  actions: readonly SessionListKey[]
  newSession?: ReturnType<DrawnSessionList["newSession"]>
  theme: TuiTheme
  /** Total pane height; the scroll viewport subtracts the search/footer chrome. */
  height: number
  rowWidth: number
  /** Whether a chat's facts stand beside its title when both fit in the line. */
  factsBeside: boolean
  /** The identity of the row of the chat in front. */
  frontRow?: string
  now: number
  onClose: () => void
  /** The identity of the row whose delete waits on a second press. */
  confirmDeleteRow?: string
  /** The identities of the deleted rows that wait to leave the list. */
  deletingRows?: ReadonlySet<string>
  filterQuery: string
  inputPresentation: TextEditorPresentation
  inputPlaceholder: string
  renaming: boolean
  renameField?: "title" | "shortTitle"
  renamePresentation: (field: "title" | "shortTitle") => TextEditorPresentation
  onRowClick: (rowIndex: number, start?: boolean) => void
}

/** The lines around the scrollbox of a list `width` columns wide: search
 *  input + padding (2), the rename fields (3 or 4), the capped count or Back (1), the
 *  new session hint (1), and the footer lines. */
function listChromeRows(width: number, renaming: boolean, extraLine: boolean): number {
  return 3 + (renaming ? footerWidth(width) < TAB_TITLE_LABEL.length ? 4 : 3 : 0) + (extraLine ? 1 : 0) + footerLines(footerWidth(width))
}

/** The footer starts under the search text and keeps the same margin at its end. */
function footerWidth(width: number): number {
  return Math.max(1, width - 2 * LIST_MARGIN)
}

/** The height a list `width` columns wide needs to show its chrome, every
 *  footer line, and one row. A smaller pane would cut the footer. */
export function sessionListMinHeight(width: number, renaming: boolean, extraLine: boolean): number {
  return listChromeRows(width, renaming, extraLine) + 1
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

  const { keymap } = useKeymap()
  const newHint = createMemo(() => {
    if (!props.newSession || props.renaming) return ""
    const chord = keymap.chordFor("new")
    if (props.actions.some((action) => action.key === chord)) return ""
    const prefix = `${chord} new in `
    return prefix + projectNameToWidth(props.newSession.name, Math.max(1, footerWidth(props.rowWidth) - displayWidth(prefix)))
  })
  const footerRows = createMemo((): readonly string[] => {
    const width = footerWidth(props.rowWidth)
    if (props.renaming) return SESSION_CONTROL_COPY
    const selected = props.result.rows[props.cursor]
    const enter = selected && enterKey(selected)
    return hintRows([...(enter ? [enter] : []), ...props.actions, SESSION_LIST_KEYS.close], width)
  })

  const fieldWidth = () => Math.max(1, footerWidth(props.rowWidth) - CLOSE_COLUMNS)

  const listHeight = createMemo(() =>
    Math.max(1, props.height - listChromeRows(props.rowWidth, props.renaming, props.result.capped || props.result.projectView !== undefined)))
  const onlySearch = createMemo(() => props.result.rows.length === 1 && props.result.rows[0]?.kind === "search" && listHeight() > 1)
  const viewportHeight = () => listHeight() - (onlySearch() ? 1 : 0)

  const rowLayout = createMemo((): PickerRowLayout => ({
    rowWidth: props.rowWidth, factsBeside: props.factsBeside, now: props.now, timeAgoWidth: props.result.timeAgoWidth,
    ...(props.frontRow === undefined ? {} : { frontRow: props.frontRow }),
  }), undefined, { equals: sameLayout })

  /** A catalog refresh can replace all rows. Reuse measures for unchanged titles. */
  const measuredRows = createMemo<readonly MeasuredPickerRow[]>((before) => {
    const layout = rowLayout()
    const held = new Map(before.map((measured) => [measured.row.id, measured]))
    return props.result.rows.map((row) => measurePickerRow(row, layout, held.get(row.id)))
  }, [])

  // Each line already needs a key for scroll anchoring. Index its row at the
  // same time so even a jump to the end only mounts the visible rows.
  const lineIndex = createMemo(() => {
    const starts: number[] = []
    const keys: string[] = []
    const indices: number[] = []
    // A chat can head both viewports. Anchoring across them would move the
    // overview before View all saves its scroll position.
    const scoped = props.result.projectView !== undefined
    for (const [index, { row, lines }] of measuredRows().entries()) {
      const key = scoped ? `project:${row.id}` : row.id
      starts.push(keys.length)
      for (let line = 0; line < lines; line++) {
        indices.push(index)
        keys.push(line === 0 ? key : `${key}:${line}`)
      }
    }
    return { starts, keys, indices }
  })
  const [scrollTop, setScrollTop] = createSignal(0)
  function attach(box: ScrollBoxRenderable): void {
    const moved = () => { setScrollTop(box.scrollTop) }
    box.verticalScrollBar.on("change", moved)
    onCleanup(() => { box.verticalScrollBar.off("change", moved) })
    moved()
    setScrollboxRef(box)
  }
  const visible = createMemo(() => {
    const { starts, indices } = lineIndex()
    const top = Math.min(scrollTop(), Math.max(0, indices.length - viewportHeight()))
    const first = indices[top] ?? 0
    const end = (indices[top + viewportHeight() - 1] ?? measuredRows().length - 1) + 1
    return { first, above: starts[first] ?? 0, below: indices.length - (starts[end] ?? indices.length), rows: measuredRows().slice(first, end) }
  })

  let overviewTop: number | undefined
  function syncCursorScroll(scrollbox: ScrollBoxRenderable): boolean {
    const cursor = props.cursor
    const maxH = viewportHeight()
    const cursorRow = measuredRows()[cursor]
    if (cursorRow === undefined || maxH <= 0) return false
    if (props.result.projectView) {
      if (overviewTop === undefined) {
        overviewTop = scrollbox.scrollTop
        scrollbox.scrollTo(0)
      }
    } else if (overviewTop !== undefined) {
      // An empty search remounts the scrollbox. Until layout its range is
      // zero, so a normal cursor reveal would replace the saved offset.
      const target = overviewTop
      const revision = props.navigationRevision
      overviewTop = undefined
      scrollbox.scrollTo(target)
      scrollbox.afterLayout(() => {
        if (untrack(() => props.navigationRevision) === revision) scrollbox.scrollTo(target)
      })
      return true
    }
    const top = scrollbox.scrollTop
    const bottom = top + maxH - 1
    const { starts } = lineIndex()
    const cursorBottom = (starts[cursor] ?? 0) + cursorRow.lines - 1
    // The heading and the note above the row show with it only while the row stays in view.
    let reveal = cursor
    while (reveal > 0 && cursorBottom - (starts[reveal - 1] ?? 0) < maxH) {
      const above = props.result.rows[reveal - 1]
      if (isSelectablePickerRow(above) && above.kind !== "new") break
      reveal--
      if (above?.kind === "new") break
    }
    const revealTop = starts[reveal] ?? 0
    if (revealTop < top) scrollbox.scrollTo(revealTop)
    else if (cursorBottom > bottom) scrollbox.scrollTo(Math.max(0, cursorBottom - maxH + 1))
    return true
  }

  useListSelectionReveal({
    viewport: scrollboxRef,
    revision: () => props.navigationRevision,
    layout: () => [props.result.rows, props.rowWidth, viewportHeight()],
    // One key per line, so the reader's anchor survives rows of more than one line.
    fixedKeys: () => lineIndex().keys,
    selectedKey: () => {
      const { starts, keys } = lineIndex()
      const start = starts[props.cursor]
      return start === undefined ? undefined : keys[start]
    },
    elements: () => [],
    reveal: syncCursorScroll,
  })

  return (
    <>
      <box paddingLeft={LIST_MARGIN} paddingRight={LIST_MARGIN} paddingBottom={1} flexDirection="column">
        <Show when={props.result.projectView}>{(view) => (
          <box height={1} width={fieldWidth()} flexDirection="row">
            <text flexGrow={1} selectable={false} fg={props.theme.primary} wrapMode="none" overflow="hidden" onMouseDown={() => view().backToProjects()}>
              <b>{props.filterQuery || props.renaming ? "  " : view().backArrow === "left" ? "← " : "→ "}Back to projects</b>{" · "}<span style={{ fg: projectColor(props.theme, view().colorSlot) ?? props.theme.primary }}>{projectNameToWidth(view().name, Math.max(1, fieldWidth() - displayWidth("← Back to projects · ") - NEW_SESSION_LABEL.length - 1))}</span>
            </text>
            <Show when={props.newSession}>{(target) => (
              <text flexShrink={0} selectable={false} fg={props.theme.primary} attributes={BOLD} onMouseDown={() => target().start()}>{NEW_SESSION_LABEL}</text>
            )}</Show>
          </box>
        )}</Show>
        <Show when={props.renaming}><text fg={props.theme.textMuted}>Title</text></Show>
        <ControlledTextField
          presentation={props.renaming ? props.renamePresentation("title") : props.inputPresentation}
          focused={!props.renaming || props.renameField === "title"}
          selectionForeground={props.theme.selectionForeground}
          selectionBackground={props.theme.selectionBackground}
          placeholder={props.renaming ? "Title" : props.inputPlaceholder}
          width={fieldWidth()}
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
            width={fieldWidth()}
            textColor={props.theme.text}
            placeholderColor={props.theme.textMuted}
          />
        </Show>
      </box>
      <Show when={props.result.rows.length === 0 || onlySearch()}>
        <box height={onlySearch() ? 1 : listHeight()} paddingLeft={2}>
          <text fg={props.theme.textMuted} wrapMode="none">{emptyMessage()}</text>
        </box>
      </Show>
      <Show when={props.result.rows.length > 0}>
        <scrollbox
          ref={attach}
          height={viewportHeight()}
          scrollbarOptions={{ visible: false }}
        >
          <box height={visible().above} flexShrink={0} />
          <Key each={visible().rows} by={({ row }) => row.id}>
            {(measured, index) => (
              <PickerListRow
                measured={measured()}
                rowIndex={visible().first + index()}
                cursor={props.cursor}
                theme={props.theme}
                confirmDeleteRow={props.confirmDeleteRow}
                deletingRows={props.deletingRows}
                onRowClick={props.onRowClick}
              />
            )}
          </Key>
          <box height={visible().below} flexShrink={0} />
        </scrollbox>
      </Show>
      <Show when={props.result.capped}>
        <box paddingLeft={2}>
          <text fg={props.theme.textMuted}>
            {`${props.result.totalMatches} results (showing first ${selectableRowCount(props.result.rows)})`}
          </text>
        </box>
      </Show>
      <box paddingLeft={LIST_MARGIN}>
        <ModalFooter lines={1 + footerLines(footerWidth(props.rowWidth))} rows={[newHint(), ...footerRows()]} width={footerWidth(props.rowWidth)} align="left" />
      </box>
      <text position="absolute" top={0} right={LIST_MARGIN} fg={props.theme.textMuted} selectable={false} onMouseDown={() => props.onClose()}>x</text>
    </>
  )
}

function sameLayout(before: PickerRowLayout | undefined, after: PickerRowLayout): boolean {
  return before !== undefined && before.rowWidth === after.rowWidth && before.factsBeside === after.factsBeside
    && before.frontRow === after.frontRow && before.now === after.now && before.timeAgoWidth === after.timeAgoWidth
}

function isSelectable(measured: MeasuredPickerRow): measured is MeasuredPickerRow<SelectablePickerRow> {
  return isSelectablePickerRow(measured.row)
}

function PickerListRow(props: {
  measured: MeasuredPickerRow
  rowIndex: number
  cursor: number
  theme: TuiTheme
  confirmDeleteRow?: string
  deletingRows?: ReadonlySet<string>
  onRowClick: (rowIndex: number, start?: boolean) => void
}): JSX.Element {
  const selectable = () => isSelectable(props.measured) ? props.measured : undefined
  // Only the two mounted rows that the cursor moves between draw again.
  const selected = createMemo(() => props.cursor === props.rowIndex)

  return (
    <Show when={selectable()} fallback={<TextRow row={props.measured.row} width={props.measured.layout.rowWidth} theme={props.theme} />}>
      {(measured) => {
        const row = () => measured().row
        const chat = () => {
          const current = row()
          return current.kind === "session" || current.kind === "found" ? current.chat : undefined
        }
        const spinner = useSpinnerFrame(() => chat()?.working === true)
        const mark = () => {
          const current = chat()
          return current && listedChatMark(current)
        }
        return (
          <SessionPickerRow
            measured={measured()}
            rowIndex={props.rowIndex}
            theme={props.theme}
            selected={selected()}
            isWorking={chat()?.working ?? false}
            mark={mark()}
            spinner={spinner()}
            confirming={props.confirmDeleteRow === row().id}
            deleting={props.deletingRows?.has(row().id) ?? false}
            onRowClick={props.onRowClick}
          />
        )
      }}
    </Show>
  )
}

/** A heading or a note. The cursor passes over both. */
function TextRow(props: { row: PickerRow; width: number; theme: TuiTheme }): JSX.Element {
  const note = () => props.row.kind === "note" ? props.row : undefined
  const heading = () => props.row.kind === "header" ? headingToWidth(props.row, Math.max(0, props.width - 1)) : undefined
  return (
    <box paddingRight={1} flexDirection="row">
      <Show when={heading()}>{(shown) => <>
        <text flexShrink={0} fg={props.theme.textMuted} attributes={BOLD} overflow="hidden" wrapMode="none">{shown().label}<span style={{ fg: projectColor(props.theme, shown().slot) ?? props.theme.textMuted }}>{shown().project}</span></text>
        <Show when={shown().detail}><text fg={props.theme.textMuted} overflow="hidden" wrapMode="none">{shown().detail}</text></Show>
      </>}</Show>
      <Show when={note()}>{(row) => <text fg={row().failed ? props.theme.error : props.theme.textMuted} overflow="hidden" wrapMode="none">{truncateToWidth(`  ${row().text.replace(/\s+/g, " ")}`, Math.max(0, props.width - 1), "…")}</text>}</Show>
    </box>
  )
}

/** A group heading, with the distinguishing path for message matches. */
function headingToWidth(row: Extract<PickerRow, { readonly kind: "header" }>, width: number) {
  const label = truncateToWidth(` ${row.label}`, width, "…")
  const room = width - displayWidth(label) - 2
  const path = row.path === undefined || room <= 0 ? "" : `  ${projectNameToWidth(row.path, room)}`
  const split = row.messageProject ? 1 + row.label.length - row.messageProject.label.length : label.length
  return { label: label.slice(0, split), project: label.slice(split), slot: row.messageProject?.colorSlot, detail: path }
}

/** What Enter does on a row, or nothing for one that cannot open. */
function enterKey(row: PickerRow): SessionListKey | undefined {
  switch (row.kind) {
    case "session":
    case "found": return SESSION_LIST_KEYS.open
    case "new": return SESSION_LIST_KEYS.newChat
    case "more": return SESSION_LIST_KEYS.viewAll
    case "waiting": return mayHaveEnded(row.project) ? SESSION_LIST_KEYS.joinWaiting : undefined
    case "search": return SESSION_LIST_KEYS.searchMore
    default: return undefined
  }
}

/** The widest chat actions in footer order. Project heading actions fit in fewer rows. */
const WIDEST_HINTS: readonly SessionListKey[] = [
  SESSION_LIST_KEYS.open, SESSION_ROW_KEYS.rename, SESSION_ROW_KEYS.markUnread, SESSION_ROW_KEYS.copyId,
  SESSION_ROW_KEYS.interrupt, SESSION_ROW_KEYS.closeChat, SESSION_ROW_KEYS.unpin, SESSION_ROW_KEYS.delete, SESSION_LIST_KEYS.close,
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
  return rows.filter((row) => row.kind === "session" || row.kind === "corrupt").length
}
