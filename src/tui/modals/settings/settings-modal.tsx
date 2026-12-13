/** @jsxImportSource @opentui/solid */

import { StyledText, bold as stBold, fg as stFg, type ScrollBoxRenderable, type TextChunk, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { MODAL_FRAME_CLOSE_WIDTH, MODAL_FRAME_HORIZONTAL_INSET, ModalFrame, modalFrameBackWidth } from "@tui/components/modal/modal-frame"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "@tui/terminal/text"
import { createEffect, createMemo, createSignal, For, Index, Match, onCleanup, Show, Switch } from "solid-js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import type { FilteredResult } from "../../components/modal/select/modal-select-types.js"
import { refusalReason, type SettingsView, type SettingsVisibleRow } from "./settings-modal-types.js"

import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { WORKFLOWS_MODE_LABELS } from "../../../protocol/client/capabilities.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"
import { SETTINGS_INDEX } from "../../../protocol/settings/setting-catalog.js"
interface SettingsModalProps {
  cursor: number
  view: SettingsView
  onClose: () => void
  onEditBlur?: () => void
  onActivate: (index: number) => void
  onToggle: (rowIndex: number) => void
  onSelect: (rowIndex: number) => void
}


export function SettingsModal(props: SettingsModalProps) {
  const wrappedLineCount = useWrappedLineCount()
  const { theme } = useTheme()
  const visibleItems = createMemo<readonly SettingsVisibleRow[]>(() => props.view.kind === "list" ? props.view.rows : [])
  /** The footer rows of the views that hold a list. */
  const footerRows = createMemo((): readonly string[] => {
    const view = props.view
    if (view.kind === "multiselect") return [MODAL_CONTROL_COPY.settings.multiselect, ""]
    if (view.kind === "single-select") return [MODAL_CONTROL_COPY.settings.singleSelect, view.hotkeyHint ?? ""]
    if (view.kind === "confirmation") return [MODAL_CONTROL_COPY.settings.confirmation]
    if (view.kind === "list") {
      if (view.rows.length === 0) return [view.label ? MODAL_CONTROL_COPY.settings.emptyTopic : MODAL_CONTROL_COPY.settings.empty]
      if (view.rows.some(row => row.kind === "group")) return [MODAL_CONTROL_COPY.settings.topics]
      const row = view.rows[props.cursor]
      if (row?.kind !== "cycle" || !row.onStep || refusalReason(row)) {
        return [view.label ? MODAL_CONTROL_COPY.settings.groupSelect : MODAL_CONTROL_COPY.settings.select]
      }
      if (view.label !== undefined) return [MODAL_CONTROL_COPY.settings.group]
    }
    return [MODAL_CONTROL_COPY.settings.list]
  })
  // Frame chrome (5), the spacer, the filter and its padding (2), and under
  // the list its padding and the description (2).
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.settings, { reservedRows: 10, footerRows })
  const rowContentWidth = createMemo(() => Math.max(0, modalWidth() - 9))
  const valueColumn = createMemo(() => {
    const rows = visibleItems()
    const widestLabel = Math.max(0, ...rows.map((row) => displayWidth(row.label) + displayWidth(scopeMarkText(row)) + (row.warning === undefined ? 0 : 4)))
    const widestValue = Math.max(0, ...rows.map((row) => displayWidth(displayValue(row))))
    // A value states the setting, so labels give up columns first; they keep
    // at least half the row, and only a value wider than that is cut. A value
    // that is cut anyway also gives up the columns that a whole scope mark
    // beside a short name needs (PI-INTERACTION-199), down to a recognizable value.
    const half = Math.floor(rowContentWidth() / 2)
    const wholeValueColumn = rowContentWidth() - widestValue
    const widestMarkedLabel = Math.max(0, ...rows.filter((row) => row.scopeMark?.() !== undefined).map((row) => Math.min(displayWidth(row.label), MIN_RECOGNIZABLE_WIDTH) + displayWidth(scopeMarkText(row)) + (row.warning === undefined ? 0 : 4)))
    const labelColumn = wholeValueColumn >= half ? wholeValueColumn : Math.max(half, Math.min(widestMarkedLabel + 4, rowContentWidth() - MIN_RECOGNIZABLE_WIDTH))
    return Math.max(4, Math.min(widestLabel + 4, labelColumn))
  })
  const footerDescription = createMemo(() => {
    const row = visibleItems()[props.cursor]
    if (!row) return ""
    if (row.kind === "group" && row.warning) return `${row.description}\n[!] ${row.warning}`
    const reason = refusalReason(row)
    if (reason) return reason
    if (row.warning) return `[!] ${row.warning}`
    const valueClipped = displayWidth(displayValue(row)) > rowContentWidth() - valueColumn()
    const markClipped = row.scopeMark?.() && displayWidth(scopeMarkText(row)) + Math.min(displayWidth(row.label), MIN_RECOGNIZABLE_WIDTH) + 4 > valueColumn()
    if (valueClipped || markClipped) return `${row.label}${scopeMarkText(row)}: ${rowValue(row)}\n${row.description ?? ""}`
    return row.description ?? ""
  })
  // The description wraps, so the list gives up each line past the first
  // and the whole modal still fits the terminal.
  const listHeight = createMemo(() => Math.max(1, listMaxHeight() - (wrappedLineCount(footerDescription() || " ", Math.max(1, modalWidth() - 8)) - 1)))
  const rowHeight = () => visibleItems()[0]?.topic === undefined ? 1 : 2
  const viewport = createMemo(() => Math.max(1, Math.floor(listHeight() / rowHeight())))
  // The headings take a line each, but are not cursor or mouse targets.
  const firstTopic = createMemo(() => visibleItems().findIndex(row => row.kind === "group"))
  const heading = (index: number) => firstTopic() <= 0 ? undefined
    : index === 0 ? SETTINGS_INDEX.quick : index === firstTopic() ? SETTINGS_INDEX.all : undefined
  const lineAt = (index: number) => index * rowHeight() + (firstTopic() <= 0 ? 0 : index < firstTopic() ? 1 : 2)
  const lines = createMemo(() => lineAt(visibleItems().length))
  const counter = createMemo(() => lines() > viewport() * rowHeight() ? `${props.cursor + 1}/${visibleItems().length}` : "")
  const title = createMemo(() => {
    const label = props.view.label
    if (!label) return KERNEL_COMMAND_NAMES.settings
    const path = `${KERNEL_COMMAND_NAMES.settings} › ${label}`
    const back = props.view.kind === "list" && props.view.back ? modalFrameBackWidth("Back") : 0
    const accessory = counter() ? displayWidth(counter()) + 1 : 0
    const width = modalWidth() - MODAL_FRAME_HORIZONTAL_INSET - MODAL_FRAME_CLOSE_WIDTH - back - accessory
    return displayWidth(path) <= width ? path : truncateToWidth(label, width)
  })
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()
  const listScroll = createModalScrollController()
  onCleanup(listScroll.detach)
  createEffect(() => {
    const scrollbox = scrollboxRef()
    if (!scrollbox || props.view.kind !== "list") return
    const line = lineAt(props.cursor)
    const height = viewport() * rowHeight()
    const start = heading(props.cursor) && height > 1 ? line - 1 : line
    const top = scrollbox.scrollTop
    if (start < top) listScroll.scrollTo(start)
    else if (line + rowHeight() > top + height) listScroll.scrollTo(line + rowHeight() - height)
    else listScroll.scrollTo(top)
  })

  return (
    <ModalFrame
      title={title()} width={modalWidth()} onClose={() => props.onClose()} onMouseDown={props.onEditBlur}
      back={props.view.kind === "list" && props.view.back ? { label: "Back", onPress: props.view.back } : undefined}
      titleAccessory={
        <Show when={counter()}>
          <text fg={theme.textMuted}>{counter()}</text>
        </Show>
      }
    >
      <box height={1} />
      <Switch>
        <Match when={props.view.kind === "list" ? props.view : null}>
          {(view) => (
            <>
              <box paddingLeft={2} paddingBottom={1}>
                <ControlledTextField presentation={view().presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="search all settings" width={Math.max(1, modalWidth() - 8)} textColor={theme.text} placeholderColor={theme.textMuted} />
              </box>
              <scrollbox
                ref={(el: ScrollBoxRenderable) => { listScroll.attach(el); setScrollboxRef(el) }}
                height={Math.max(1, Math.min(lines(), viewport() * rowHeight()))}
                scrollbarOptions={{ visible: false }}
              >
                <Index each={visibleItems()} fallback={<text fg={theme.textMuted}>{view().presentation.value.trim() ? "No matches" : "No settings"}</text>}>
                  {(row, index) => <>
                    <Show when={heading(index)}>{label => <text fg={theme.textMuted} wrapMode="none">{`  ${label()}`}</text>}</Show>
                    <SettingsModalRow row={row()} index={index} cursor={props.cursor} valueColumn={valueColumn()} onActivate={props.onActivate} />
                  </>}
                </Index>
              </scrollbox>
              <box paddingTop={1} flexDirection="column" alignItems="center">
                {/* A reason can be longer than one line, so it wraps whole instead of losing its end. */}
                <text fg={theme.textMuted} wrapMode="word">{footerDescription() || " "}</text>
                <ModalFooter rows={footerRows()} />
              </box>
            </>
          )}
        </Match>
        <Match when={props.view.kind === "edit" ? props.view : null}>
          {(view) => <SettingsEditor view={view()} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "multiselect" ? props.view : null}>
          {(view) => (
            <>
              <box paddingLeft={2} paddingBottom={1}>
                <ControlledTextField presentation={view().presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="type to filter" width={Math.max(1, modalWidth() - 8)} textColor={theme.text} placeholderColor={theme.textMuted} />
              </box>
              <ModalSelect
                result={markSelected(view().result, view().selectedIds)}
                cursor={view().cursor}
                theme={theme}
                listMaxHeight={listMaxHeight()}
                onRowClick={props.onToggle}
                footerRows={footerRows()}
              />
            </>
          )}
        </Match>
        <Match when={props.view.kind === "single-select" ? props.view : null}>
          {(view) => (
            <>
              <Show when={view().filterable}>
                <box paddingLeft={2} paddingBottom={1}>
                  <ControlledTextField presentation={view().presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="type to filter" width={Math.max(1, modalWidth() - 8)} textColor={theme.text} placeholderColor={theme.textMuted} />
                </box>
              </Show>
              <ModalSelect
                result={view().result}
                cursor={view().cursor}
                current={view().currentId}
                theme={theme}
                listMaxHeight={listMaxHeight()}
                onRowClick={props.onSelect}
                footerRows={footerRows()}
              />
            </>
          )}
        </Match>
        <Match when={props.view.kind === "confirmation" ? props.view : null}>
          {(view) => <SettingsConfirmation view={view()} maxHeight={listMaxHeight()} />}
        </Match>
      </Switch>
    </ModalFrame>
  )
}

/** The checkbox marker is presentation over the row's own selected ids, so the
 *  controller never holds a copy of what is selected. */
function markSelected(result: FilteredResult<string>, selectedIds: readonly string[]): FilteredResult<string> {
  const selected = new Set(selectedIds)
  return {
    ...result,
    rows: result.rows.map((row) => row.kind === "option"
      ? { ...row, option: { ...row.option, statusIcon: selected.has(row.option.id) ? "[x]" : "[ ]" } }
      : row),
  }
}

function SettingsModalRow(props: { row: SettingsVisibleRow; index: number; cursor: number; valueColumn: number; onActivate: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => new StyledText(rowChunks(props.row, active(), theme, props.valueColumn)))

  return (
    <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onActivate(props.index)}>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" />
      <Show when={props.row.topic}>
        {(topic) => <text fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{`  ${topic()}`}</text>}
      </Show>
    </box>
  )
}

function rowChunks(row: SettingsVisibleRow, active: boolean, theme: ReturnType<typeof useTheme>["theme"], valueColumn: number): TextChunk[] {
  const marker = stFg(active ? theme.primary : theme.textMuted)(active ? ">" : " ")
  const warning = row.warning === undefined ? "" : "[!] "
  const labelWidth = Math.max(0, valueColumn - 4 - displayWidth(warning))
  // The mark takes its columns before the name does, so a narrow terminal or
  // a long value shortens the name and never hides what the row applies to.
  const mark = fittedScopeMark(row, labelWidth - Math.min(displayWidth(row.label), MIN_RECOGNIZABLE_WIDTH))
  const label = truncateToWidth(row.label, labelWidth - displayWidth(mark))
  const gap = " ".repeat(Math.max(2, valueColumn - 2 - displayWidth(warning) - displayWidth(label) - displayWidth(mark)))
  const value = rowValue(row)

  return [
    marker,
    stFg(theme.text)(" "),
    ...(warning === "" ? [] : [stFg(theme.warning)(warning)]),
    settingsLabelChunk(label, active, theme),
    ...(mark === "" ? [] : [stFg(theme.textMuted)(mark)]),
    stFg(theme.text)(gap),
    stFg(valueColor(value, active, theme))(displayValue(row)),
  ]
}

const SCOPE_MARK_SEPARATOR = " · "
/** The columns a cut name or a cut value keeps, enough to recognize it. */
const MIN_RECOGNIZABLE_WIDTH = 10

/** The scope mark as it follows the row's name (PI-INTERACTION-199), or "" for a row that applies to every project. */
function scopeMarkText(row: SettingsVisibleRow): string {
  const mark = row.scopeMark?.()
  return mark === undefined ? "" : `${SCOPE_MARK_SEPARATOR}${mark}`
}

/** The scope mark when it fits whole in `room` columns, else "": a cut mark
 *  reads as a different word, so it shows whole or not at all. */
function fittedScopeMark(row: SettingsVisibleRow, room: number): string {
  const mark = scopeMarkText(row)
  return displayWidth(mark) <= room ? mark : ""
}

function rowValue(row: SettingsVisibleRow): string {
  if (row.unavailableReason?.()) return "N/A"
  return row.kind === "navigation" || row.kind === "confirmation" || row.kind === "group" ? "→" : row.value()
}

/** The value as the row shows it: a value that arrows step sits between ‹ and ›. */
function displayValue(row: SettingsVisibleRow): string {
  const value = rowValue(row)
  return row.kind === "cycle" && row.onStep !== undefined && refusalReason(row) === undefined ? `‹ ${value} ›` : value
}

/** YES, On, Ask first, NO, Off, None, N/A, and the CLI-forced policy label
 *  are the status vocabulary every row shares, so they keep one colour
 *  wherever the cursor is; any other value follows the cursor. Ask first and
 *  a CLI-forced policy are effective capabilities, so they read as enabled;
 *  None is a disabled numeric limit, so it reads as off. */
function valueColor(value: string, active: boolean, theme: ReturnType<typeof useTheme>["theme"]) {
  if (value === "YES" || value === WORKFLOWS_MODE_LABELS.ask || value === "On" || value === "On - active" || value === "On - not configured" || value === "On for this run via CLI") return theme.primary
  if (value === "NO" || value === "Off" || value === "None" || value === "N/A") return theme.textMuted
  return active ? theme.primary : theme.textMuted
}

function settingsLabelChunk(label: string, active: boolean, theme: ReturnType<typeof useTheme>["theme"]): TextChunk {
  return active ? stBold(stFg(theme.text)(label)) : stFg(theme.textSubtle)(label)
}

function SettingsEditor(props: { view: Extract<SettingsView, { kind: "edit" }>; width: number }) {
  const { theme } = useTheme()

  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{props.view.hint}</text>
      <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}>
        <ControlledTextField presentation={props.view.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={props.view.current} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <text fg={theme.error} wrapMode="word">{props.view.error ?? " "}</text>
      <ModalFooter rows={[props.view.saving ? "Saving..." : props.view.action ? MODAL_CONTROL_COPY.settings.action : MODAL_CONTROL_COPY.settings.edit]} align="left" />
    </box>
  )
}

function SettingsConfirmation(props: { view: Extract<SettingsView, { kind: "confirmation" }>; maxHeight: number }) {
  const { theme } = useTheme()
  const selection = () => "phase" in props.view ? props.view : undefined
  const candidates = () => selection()?.candidates ?? []
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const cursor = () => candidates().findIndex((candidate) => candidate.id === selection()?.selectedId)
  const height = () => Math.min(candidates().length, Math.max(1, props.maxHeight - 8))
  const disabled = () => selection()?.phase === "loading" || (candidates().length > 0 && selection()?.selectedId === undefined)
  useKeyedListScroll({ scrollbox: scroll, keys: () => candidates().map((candidate) => candidate.id), cursor, anchor: cursor, height })
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.text} wrapMode="word">{props.view.message}</text>
      <Show when={candidates().length > 0}>
        <text fg={theme.textMuted}>Move sessions to (required, Up/Down to choose)</text>
        <scrollbox ref={setScroll} height={height()} scrollbarOptions={{ visible: false }}>
          <For each={candidates()}>{(candidate) => <text fg={candidate.id === selection()?.selectedId ? theme.primary : theme.text} wrapMode="none" overflow="hidden">{candidate.id === selection()?.selectedId ? "> " : "  "}{candidate.displayName}</text>}</For>
        </scrollbox>
      </Show>
      <Show when={selection()?.error}><text fg={theme.error} wrapMode="word">{selection()?.error}</text></Show>
      <Show when={!selection()?.pending} fallback={<text fg={theme.textMuted}>Deleting...</text>}>
        <box flexDirection="row" gap={2}>
          <text fg={props.view.choice === "cancel" ? theme.primary : theme.text}>{props.view.choice === "cancel" ? "> " : "  "}Cancel</text>
          <text fg={disabled() ? theme.textMuted : props.view.choice === "confirm" ? theme.primary : theme.text}>{props.view.choice === "confirm" ? "> " : "  "}{props.view.actionLabel}{disabled() ? " (disabled)" : ""}</text>
        </box>
        <ModalFooter rows={[MODAL_CONTROL_COPY.settings.confirmation]} align="left" />
      </Show>
    </box>
  )
}