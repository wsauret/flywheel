/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { useSpinnerFrame } from "../../components/activity/use-spinner-frame.js"
import { projectColor } from "../../context/theme/project-color.js"
import { useKeymap } from "@tui/context/keymap"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { displayWidth, truncateToWidth, useWrappedLineCount, wrapToWidth } from "@tui/terminal/text.js"
import { wrapHintRows, wrapHints } from "@tui/terminal/hint-lines.js"
import { createMemo, createSignal, onCleanup, Show, untrack, type JSX } from "solid-js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import { Key } from "@solid-primitives/keyed"
import { LIST_MARGIN, quietBlock, measurePickerRow, SessionPickerRow, type PickerRowLayout, type MeasuredPickerRow } from "./session-picker-row.js"
import type { DrawnSessionList, HeadingMark, PickerRow, SelectablePickerRow, SessionPickerResult } from "./picker-types.js"
import { mayHaveEnded } from "./waiting-chats.js"
import { projectNameToWidth } from "./picker-helpers.js"
import { isSelectablePickerRow } from "./picker-rows.js"
import { firstReadFailure } from "../../../protocol/runtime/reading.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { ADD_PROJECT_COPY } from "../../../protocol/client/projects/add-project.js"
import { SESSION_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { formatTimeAgo } from "../../../protocol/client/format.js"
import { TAB_TITLE_LABEL } from "../../../protocol/runtime/app-service-types.js"
import { ADD_PROJECT_KEYS, SESSION_LIST_KEYS, SESSION_ROW_KEYS, type SessionListKey } from "../../terminal/keymap/session-list-keys.js"

/** The closing mark at the end of the search field's line, with a space before it. */
const CLOSE_COLUMNS = 2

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
  /** The identity of the row of the chat in front. */
  frontRow?: string
  /** The identities of the rows whose chat has a tab. */
  tabRows?: ReadonlySet<string>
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
  onRowClick: (rowIndex: number, mark?: HeadingMark) => void
}

/** The lines around the scrollbox of a list `width` columns wide: search
 *  input + padding (2), the rename fields (3 or 4), the capped count or Back (1), the
 *  new session hint (1), and the footer lines. */
function listChromeRows(width: number, renaming: boolean, extraLine: boolean, addLines: number): number {
  return addLines + 3 + (renaming ? footerWidth(width) < TAB_TITLE_LABEL.length ? 4 : 3 : 0) + (extraLine ? 1 : 0) + footerLines(footerWidth(width))
}

/** The footer starts under the search text and keeps the same margin at its end. */
function footerWidth(width: number): number {
  return Math.max(1, width - 2 * LIST_MARGIN)
}

/** The height a list `width` columns wide needs to show its chrome, every
 *  footer line, and one row. A smaller pane would cut the footer. */
export function sessionListMinHeight(width: number, renaming: boolean, extraLine: boolean, addLines = 0): number {
  return listChromeRows(width, renaming, extraLine, addLines) + 1
}

export function SessionPickerList(props: SessionPickerListProps): JSX.Element {
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()

  const emptyMessage = () => {
    // The line under the search field says that it searches.
    if (props.result.searchingMessages) return ""
    const query = props.filterQuery.trim()
    if (!query) return "No sessions yet"
    const prefix = 'No sessions match "'
    const room = props.rowWidth - 2 - prefix.length - 1
    return prefix + truncateToWidth(query, room, "…") + '"'
  }

  const addRow = createMemo(() => { const last = props.result.rows.at(-1); return last?.kind === "add" ? last : undefined })
  /** The rows that scroll. Add project keeps its place under them. */
  const listed = createMemo(() => addRow() ? props.result.rows.slice(0, -1) : props.result.rows)
  const addSelected = () => props.result.rows[props.cursor]?.kind === "add"
  const chooseAdd = () => props.onRowClick(props.result.rows.length - 1)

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
    const page = props.result.projectView ?? props.result.addView
    const back = page && !props.filterQuery ? [backHint(page.backArrow, !!props.result.addView)] : []
    return hintRows([...(enter ? [enter] : []), ...props.actions, ...back, SESSION_LIST_KEYS.close], width)
  })

  const fieldWidth = () => Math.max(1, footerWidth(props.rowWidth) - CLOSE_COLUMNS)

  const listHeight = createMemo(() =>
    Math.max(1, props.height - listChromeRows(props.rowWidth, props.renaming, props.result.capped || props.result.projectView !== undefined || props.result.addView !== undefined, addProjectLines(props.result, props.rowWidth, props.renaming))))
  const onlySearch = createMemo(() => listed().length === 1 && listed()[0]?.kind === "search" && listHeight() > 1)
  const viewportHeight = () => listHeight() - (onlySearch() ? 1 : 0)

  const rowLayout = createMemo((): PickerRowLayout => ({ rowWidth: props.rowWidth }))

  const datedLayout = createMemo(() => ({ ...rowLayout(), dated: true }))
  // Only the oldest relative time can be first to need a date. Until then
  // a minute tick updates visible times without measuring the catalog.
  const wrappedLineCount = useWrappedLineCount()
  /** `ReadingView` wraps its own words, so only the renderer's measure agrees with it. Its Retry takes one more line. */
  function measure(row: PickerRow, layout: PickerRowLayout, before: MeasuredPickerRow | undefined): MeasuredPickerRow {
    // A project that retries above other results keeps the space of its reason and button.
    if (row.kind === "reading" && row.id !== "read" && before) return { row, layout, lines: before.lines }
    if (row.kind !== "retry") return measurePickerRow(row, layout, before)
    return { row, layout, lines: wrappedLineCount(firstReadFailure(row.what, row.of.cause), footerWidth(layout.rowWidth)) + 1 }
  }
  const measurements = createMemo<{
    rows: readonly PickerRow[]
    layout: PickerRowLayout
    oldest: number
    measured: readonly MeasuredPickerRow[]
  }>((before) => {
    const rows = listed()
    const layout = rowLayout()
    const dated = datedLayout()
    const now = props.now
    const usesDate = (time: number) => formatTimeAgo(time, now).length > 3
    if (before?.rows === rows && before.layout === layout && !usesDate(before.oldest)) return before
    const held = new Map(before?.measured.map((measured) => [measured.row.id, measured]))
    let oldest = Infinity
    const measured = rows.map((row) => {
      if (row.kind === "session" || row.kind === "found") {
        const time = row.lastActiveAt
        if (usesDate(time)) return measure(row, dated, held.get(row.id))
        if (time < oldest) oldest = time
      }
      return measure(row, layout, held.get(row.id))
    })
    return { rows, layout, oldest, measured }
  })
  const measuredRows = () => measurements().measured

  // Each line already needs a key for scroll anchoring. Index its row at the
  // same time so even a jump to the end only mounts the visible rows.
  const lineIndex = createMemo(() => {
    const starts: number[] = []
    const keys: string[] = []
    const indices: number[] = []
    // A chat can head both viewports. Anchoring across them would move the
    // overview before View all saves its scroll position.
    const scoped = props.result.projectView !== undefined || props.result.addView !== undefined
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
    if (props.result.projectView || props.result.addView) {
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
    if (cursorRow === undefined || maxH <= 0) return false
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
    reveal: syncCursorScroll,
  })

  return (
    <>
      <box paddingLeft={LIST_MARGIN} paddingRight={LIST_MARGIN} paddingBottom={1} flexDirection="column">
        <Show when={props.result.projectView}>{(view) => (
          <box height={1} width={fieldWidth()} flexDirection="row">
            <text flexGrow={1} selectable={false} fg={props.theme.text} wrapMode="none" overflow="hidden" onMouseDown={() => view().backToProjects()}>
              {view().backArrow === "left" ? "← " : "→ "}<b><span style={{ fg: projectColor(props.theme, view().colorSlot) ?? props.theme.text }}>{projectNameToWidth(view().name, Math.max(1, fieldWidth() - 22))}</span></b><span style={{ fg: props.theme.textMuted }}>{`  ${view().count} session${view().count === 1 ? "" : "s"}`}</span>
            </text>
            <Show when={props.newSession}>{(target) => (
              <text flexShrink={0} selectable={false} fg={props.theme.text} attributes={BOLD} onMouseDown={() => target().start()}>{" + "}</text>
            )}</Show>
          </box>
        )}</Show>
        <Show when={props.result.addView}>{(view) => (
          <text height={1} selectable={false} fg={props.theme.text} attributes={BOLD} onMouseDown={() => view().back()}>{view().backArrow === "left" ? "← " : "→ "}{ADD_PROJECT_COPY.action}</text>
        )}</Show>
        <Show when={props.renaming}><text fg={props.theme.textMuted}>Title</text></Show>
        <Show when={!props.renaming}><box position="absolute" top={props.result.projectView || props.result.addView ? 1 : 0} left={1} width={props.rowWidth - 2 - (props.result.projectView || props.result.addView ? 0 : 3)} height={1} backgroundColor={quietBlock(props.theme)} /></Show>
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
        <Show when={props.renaming ? undefined : props.result.status}>{(status) => (
          <text position="absolute" bottom={0} left={LIST_MARGIN} height={1} fg={status().failed ? props.theme.error : props.theme.textMuted} wrapMode="none">{truncateToWidth(status().text.replace(/\s+/g, " "), footerWidth(props.rowWidth), "…")}</text>
        )}</Show>
      </box>
      <Show when={listed().length === 0 || onlySearch()}>
        <box height={onlySearch() ? 1 : listHeight()} paddingLeft={2}>
          <text fg={props.theme.textMuted} wrapMode="none">{emptyMessage()}</text>
        </box>
      </Show>
      <Show when={listed().length > 0}>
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
                now={props.now}
                rowIndex={visible().first + index()}
                cursor={props.cursor}
                frontRow={props.frontRow}
                tabRows={props.tabRows}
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
      <Show when={addRow() && !props.renaming}>
        <box flexShrink={0} height={addProjectLines(props.result, props.rowWidth, props.renaming)} width={props.rowWidth} selectable={false} onMouseDown={chooseAdd}>
          <box position="absolute" top={0} left={1} width={props.rowWidth - 2} height={1} backgroundColor={addSelected() ? props.theme.backgroundDrawerSelected : quietBlock(props.theme)} />
          <text selectable={false} position="absolute" top={0} left={0} fg={props.theme.primary}>{addSelected() ? ">" : " "}</text>
          <text selectable={false} position="absolute" top={0} left={LIST_MARGIN} fg={addSelected() ? props.theme.selectedListItemText : props.theme.text} attributes={BOLD}>{ADD_PROJECT_COPY.action}</text>
          <text selectable={false} position="absolute" top={0} right={LIST_MARGIN} fg={props.theme.textMuted}>{SESSION_LIST_KEYS.addProject.key}</text>
          <Show when={props.result.meaning}>{(meaning) => <text position="absolute" top={1} left={LIST_MARGIN} width={footerWidth(props.rowWidth)} overflow="hidden" wrapMode="word" fg={props.theme.textMuted}>{meaning()}</text>}</Show>
        </box>
      </Show>
      <box paddingLeft={LIST_MARGIN}>
        <ModalFooter lines={1 + footerLines(footerWidth(props.rowWidth))} rows={[newHint(), ...footerRows()]} width={footerWidth(props.rowWidth)} align="left" />
      </box>
      <text position="absolute" top={0} right={LIST_MARGIN} fg={props.theme.textMuted} selectable={false} onMouseDown={() => props.onClose()}>x</text>
    </>
  )
}

function isSelectable(measured: MeasuredPickerRow): measured is MeasuredPickerRow<SelectablePickerRow> {
  return isSelectablePickerRow(measured.row)
}

function PickerListRow(props: {
  measured: MeasuredPickerRow
  now: number
  rowIndex: number
  cursor: number
  frontRow?: string
  tabRows?: ReadonlySet<string>
  theme: TuiTheme
  confirmDeleteRow?: string
  deletingRows?: ReadonlySet<string>
  onRowClick: (rowIndex: number, mark?: HeadingMark) => void
}): JSX.Element {
  const selectable = () => isSelectable(props.measured) ? props.measured : undefined
  const read = () => props.measured.row.kind === "reading" || props.measured.row.kind === "retry" ? props.measured.row : undefined
  // Only the two mounted rows that the cursor moves between draw again.
  const selected = createMemo(() => props.cursor === props.rowIndex)

  return (
    <Show when={read()} fallback={<Show when={selectable()} fallback={<TextRow row={props.measured.row} lines={props.measured.below} width={props.measured.layout.rowWidth} theme={props.theme} />}>
      {(measured) => {
        const row = () => measured().row
        const spinner = useSpinnerFrame(() => {
          const current = row()
          return current.kind === "offer" ? !!current.opening : measured().chat?.mark === "working"
        })
        return (
          <SessionPickerRow
            measured={measured()}
            rowIndex={props.rowIndex}
            theme={props.theme}
            selected={selected()}
            front={props.frontRow === row().id}
            inTab={props.tabRows?.has(row().id) ?? false}
            now={props.now}
            spinner={spinner()}
            confirming={props.confirmDeleteRow === row().id}
            deleting={props.deletingRows?.has(row().id) ?? false}
            onRowClick={props.onRowClick}
          />
        )
      }}
    </Show>}>{(row) => (
      <box width={props.measured.layout.rowWidth} height={props.measured.lines} paddingLeft={LIST_MARGIN} paddingRight={LIST_MARGIN}>
        <text position="absolute" top={0} left={0} fg={props.theme.primary}>{selected() ? ">" : " "}</text>
        <ReadingView of={row().of} what={row().what} retry={{ hotkey: selected() ? "enter" : "", run: () => props.onRowClick(props.rowIndex) }}>{() => null}</ReadingView>
      </box>
    )}</Show>
  )
}

/** A heading or a note. The cursor passes over both. */
function TextRow(props: { row: PickerRow; lines?: readonly string[] | undefined; width: number; theme: TuiTheme }): JSX.Element {
  const note = () => props.row.kind === "note" && props.lines === undefined ? props.row : undefined
  const heading = () => props.row.kind === "header" ? headingToWidth(props.row, Math.max(0, props.width - 1)) : undefined
  return (
    <box paddingRight={1} flexDirection="row">
      <Show when={heading()}>{(shown) => <>
        <text flexShrink={0} fg={props.theme.text} attributes={BOLD} overflow="hidden" wrapMode="none">{shown().label}<span style={{ fg: projectColor(props.theme, shown().slot) ?? props.theme.text }}>{shown().project}</span></text>
        <Show when={shown().detail}><text fg={props.theme.textMuted} overflow="hidden" wrapMode="none">{shown().detail}</text></Show>
      </>}</Show>
      <Show when={props.lines}>{(lines) => <text paddingLeft={LIST_MARGIN} height={lines().length} fg={props.row.kind === "note" && props.row.failed ? props.theme.error : props.theme.textMuted} wrapMode="none">{lines().join("\n")}</text>}</Show>
      <Show when={note()}>{(row) => <text fg={row().failed ? props.theme.error : props.theme.textMuted} overflow="hidden" wrapMode="none">{truncateToWidth(`  ${row().text.replace(/\s+/g, " ")}`, Math.max(0, props.width - 1), "…")}</text>}</Show>
    </box>
  )
}

/** A group heading, with the distinguishing path for message matches. */
function headingToWidth(row: Extract<PickerRow, { readonly kind: "header" }>, width: number) {
  const label = truncateToWidth(`  ${row.label}`, width, "…")
  const room = width - displayWidth(label) - 2
  const path = row.path === undefined || room <= 0 ? "" : `  ${projectNameToWidth(row.path, room)}`
  const split = row.messageProject ? 2 + row.label.length - row.messageProject.label.length : label.length
  return { label: label.slice(0, split), project: label.slice(split), slot: row.messageProject?.colorSlot, detail: path }
}

/** What Enter does on a row, or nothing for one that cannot open or that waits. */
function enterKey(row: PickerRow): SessionListKey | undefined {
  if ("waits" in row && row.waits) return undefined
  switch (row.kind) {
    case "session":
    case "found": return SESSION_LIST_KEYS.open
    case "new": return SESSION_LIST_KEYS.newChat
    case "more": return SESSION_LIST_KEYS.viewAll
    case "waiting": return mayHaveEnded(row.project) ? SESSION_LIST_KEYS.joinWaiting : undefined
    case "search": return SESSION_LIST_KEYS.searchMore
    case "add": return ADD_PROJECT_KEYS.chooseFolder
    case "retry": return { key: "enter", label: ADD_PROJECT_COPY.retry }
    case "offer": return row.opening ? undefined : row.row.offer.completion ? ADD_PROJECT_KEYS.completePath : row.row.offer.kind === "listed" ? SESSION_LIST_KEYS.newChat : ADD_PROJECT_KEYS.add
    default: return undefined
  }
}

/** The fixed action and a blank line above the footer. */
export function addProjectLines(result: SessionPickerResult, width: number, renaming: boolean): number {
  if (renaming || result.rows.at(-1)?.kind !== "add") return 0
  return 2 + (result.meaning ? wrapToWidth(result.meaning, footerWidth(width)).length : 0)
}

function backHint(direction: "left" | "right", adding = false): SessionListKey {
  return { key: direction === "left" ? "←" : "→", label: adding ? "back" : "back to projects" }
}

/** The widest chat actions in footer order. Project heading actions fit in fewer rows. */
const WIDEST_HINTS: readonly SessionListKey[] = [
  SESSION_LIST_KEYS.open, SESSION_ROW_KEYS.rename, SESSION_ROW_KEYS.markUnread, SESSION_ROW_KEYS.copyId,
  SESSION_ROW_KEYS.interrupt, SESSION_ROW_KEYS.closeChat, SESSION_ROW_KEYS.unpin, SESSION_ROW_KEYS.delete, backHint("left"), SESSION_LIST_KEYS.close,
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
