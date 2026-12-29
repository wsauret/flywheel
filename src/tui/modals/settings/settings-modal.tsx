/** @jsxImportSource @opentui/solid */

import { StyledText, bold as stBold, fg as stFg, type ScrollBoxRenderable, type TextChunk, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { MODAL_FRAME_CLOSE_WIDTH, MODAL_FRAME_HORIZONTAL_INSET, ModalFrame, modalFrameBackWidth } from "@tui/components/modal/modal-frame"
import { ReadingNotice } from "@tui/components/modal/reading-view"
import { READING_RETRY_HOTKEY } from "@tui/components/modal/reading-retry"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "@tui/terminal/text"
import { BOLD } from "@tui/terminal/text-attributes"
import { createEffect, createMemo, createSignal, For, Index, Match, onCleanup, Show, Switch } from "solid-js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import type { FilteredResult } from "../../components/modal/select/modal-select-types.js"
import { refusalReason, type SettingsView, type SettingsVisibleRow } from "./settings-modal-types.js"

import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { fittedScopeMark, scopeMarkText } from "./scope-mark.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"
import { IDLE, type Held } from "../../../protocol/client/runtime/reading/reading.js"
import { SETTINGS_INDEX } from "../../../protocol/settings/setting-catalog.js"
interface SettingsModalProps {
  cursor: number
  /** The auth behind the rows. The frame marks a newer one, and a failure states its reason with Retry. */
  auth?: Held<unknown>
  onRetryAuth?: () => void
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
    const widestLabel = Math.max(0, ...rows.map(fullLabelWidth))
    const widestValue = Math.max(0, ...rows.map(row => displayWidth(displayValue(row))))
    // Labels keep at least half the row. A value
    // that is cut anyway also gives up the columns that a whole scope mark
    // beside a short name needs (PI-INTERACTION-199), down to a recognizable value.
    const half = Math.floor(rowContentWidth() / 2)
    const wholeValueColumn = rowContentWidth() - widestValue
    const widestMarkedLabel = Math.max(0, ...rows.filter((row) => row.scopeMark?.() !== undefined).map((row) => Math.min(displayWidth(row.label), MIN_RECOGNIZABLE_WIDTH) + displayWidth(scopeMarkText(row.scopeMark?.())) + (row.warning === undefined ? 0 : 4)))
    const labelColumn = wholeValueColumn >= half ? wholeValueColumn : Math.max(half, Math.min(widestMarkedLabel + 4, rowContentWidth() - MIN_RECOGNIZABLE_WIDTH))
    return Math.max(4, Math.min(widestLabel + 4, labelColumn))
  })
  // A connection state can borrow space from its own name, never from
  // another row's scope or the part that distinguishes two providers.
  const rowColumn = (row: SettingsVisibleRow) => {
    const column = valueColumn()
    if (!row.account?.()) return column
    const available = rowContentWidth() - valueWidth(row)
    if (available >= column) return column
    if (available >= fullLabelWidth(row) + 4) return available
    if (row.scopeMark?.() || row.warning || available < MIN_RECOGNIZABLE_WIDTH) return column
    const clipped = truncateToWidth(row.label, available - 4)
    return visibleItems().some(other => other !== row && truncateToWidth(other.label, available - 4) === clipped) ? column : available
  }
  const footerDescription = createMemo(() => {
    const row = visibleItems()[props.cursor]
    if (!row) return ""
    const column = rowColumn(row)
    const clipped = fullLabelWidth(row) + 4 > column || valueWidth(row) > rowContentWidth() - column
    const mark = scopeMarkText(row.scopeMark?.())
    const reading = clipped ? `${row.label}${mark}: ${[rowValue(row), row.account?.()?.text].filter(Boolean).join(" ")}` : undefined
    const reason = refusalReason(row)
    const warning = row.warning ? `[!] ${row.warning}` : undefined
    const description = row.kind === "group" || (!reason && !warning) ? row.description : undefined
    return [reading, row.override?.(), reason, description, !reason && warning].filter(Boolean).join("\n")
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
  const titleRoom = createMemo(() => {
    const back = props.view.kind === "list" && props.view.back ? modalFrameBackWidth("Back") : 0
    const accessory = counter() ? displayWidth(counter()) + 1 : 0
    return modalWidth() - MODAL_FRAME_HORIZONTAL_INSET - MODAL_FRAME_CLOSE_WIDTH - back - accessory
  })
  /** The question of a confirmation that the title row would cut. The body asks it whole. */
  const longQuestion = createMemo(() => props.view.kind === "confirmation" && displayWidth(props.view.label) > titleRoom() ? props.view.label : undefined)
  const title = createMemo(() => {
    const label = props.view.label
    if (!label || longQuestion() !== undefined) return KERNEL_COMMAND_NAMES.settings
    const path = `${KERNEL_COMMAND_NAMES.settings} › ${label}`
    return displayWidth(path) <= titleRoom() ? path : truncateToWidth(label, titleRoom())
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
      titleAccessory={counter() ? <text fg={theme.textMuted}>{counter()}</text> : undefined}
    >
      <box height={1} />
      <ReadingNotice of={props.auth ?? IDLE} what="the active profile" retry={{ hotkey: READING_RETRY_HOTKEY, run: () => props.onRetryAuth?.() }} />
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
                    <SettingsModalRow row={row()} index={index} cursor={props.cursor} valueColumn={rowColumn(row())} width={rowContentWidth()} onActivate={props.onActivate} />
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
          {(view) => <SettingsConfirmation view={view()} question={longQuestion()} maxHeight={listMaxHeight()} />}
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

function SettingsModalRow(props: { row: SettingsVisibleRow; index: number; cursor: number; valueColumn: number; width: number; onActivate: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => new StyledText(rowChunks(props.row, active(), theme, props.valueColumn, props.width)))

  return (
    <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onActivate(props.index)}>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" />
      <Show when={props.row.topic}>
        {(topic) => <text fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{`  ${topic()}`}</text>}
      </Show>
    </box>
  )
}

function rowChunks(row: SettingsVisibleRow, active: boolean, theme: ReturnType<typeof useTheme>["theme"], valueColumn: number, width: number): TextChunk[] {
  const marker = stFg(active ? theme.primary : theme.textMuted)(active ? ">" : " ")
  const warning = row.warning === undefined ? "" : "[!] "
  const labelWidth = Math.max(0, valueColumn - 4 - displayWidth(warning))
  // The mark takes its columns before the name does, so a narrow terminal or
  // a long value shortens the name and never hides what the row applies to.
  const mark = fittedScopeMark(row.scopeMark?.(), labelWidth - Math.min(displayWidth(row.label), MIN_RECOGNIZABLE_WIDTH))
  const label = truncateToWidth(row.label, labelWidth - displayWidth(mark))
  const gap = " ".repeat(Math.max(2, valueColumn - 2 - displayWidth(warning) - displayWidth(label) - displayWidth(mark)))
  const account = valueColumn + valueWidth(row) <= width ? row.account?.() : undefined
  const tone = row.unavailableReason?.() ? "textMuted" : row.valueTone?.() ?? (active ? "primary" : "textMuted")

  return [
    marker,
    stFg(theme.text)(" "),
    ...(warning === "" ? [] : [stFg(theme.warning)(warning)]),
    settingsLabelChunk(label, active, theme),
    ...(mark === "" ? [] : [stFg(theme.textMuted)(mark)]),
    stFg(theme.text)(gap),
    stFg(theme[tone])(displayValue(row)),
    ...(account ? [stFg(account.tone === "healthy" ? theme.success : account.tone === "warning" ? theme.warning : theme.textMuted)(` ${account.text}`)] : []),
  ]
}

/** The columns a cut name or a cut value keeps, enough to recognize it. */
const MIN_RECOGNIZABLE_WIDTH = 10

function rowValue(row: SettingsVisibleRow): string {
  if (row.unavailableReason?.()) return "N/A"
  return row.kind === "navigation" || row.kind === "confirmation" || row.kind === "group" ? "→" : row.value()
}

/** The value as the row shows it: a value that arrows step sits between ‹ and ›. */
function displayValue(row: SettingsVisibleRow): string {
  const value = rowValue(row)
  return row.kind === "cycle" && row.onStep !== undefined && refusalReason(row) === undefined ? `‹ ${value} ›` : value
}

function fullLabelWidth(row: SettingsVisibleRow): number {
  return displayWidth(row.label) + displayWidth(scopeMarkText(row.scopeMark?.())) + (row.warning === undefined ? 0 : 4)
}

function valueWidth(row: SettingsVisibleRow): number {
  const account = row.account?.()
  return displayWidth(displayValue(row)) + (account ? 1 + displayWidth(account.text) : 0)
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

function SettingsConfirmation(props: { view: Extract<SettingsView, { kind: "confirmation" }>; question: string | undefined; maxHeight: number }) {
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
      <box flexDirection="column">
        <Show when={props.question}>{(question) => <text fg={theme.text} attributes={BOLD} wrapMode="word">{question()}</text>}</Show>
        <text fg={theme.text} wrapMode="word">{props.view.message}</text>
      </box>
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