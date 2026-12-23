/** @jsxImportSource @opentui/solid */

import { StyledText, bold as stBold, fg as stFg, type ScrollBoxRenderable, type TextChunk, type TextRenderable } from "@opentui/core"
import { OpaqueBox } from "@tui/components/layout/opaque-box"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { BOLD } from "@tui/terminal/text-attributes"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { displayWidth, truncateToWidth } from "@tui/terminal/text"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"
import { isSelectableItem } from "./model-modal-helpers.js"
import { contextLine, descriptionLine, modalHelpRows, modalTitle } from "./model-modal-chrome.js"
import { markerKeyText, modelAssignmentText, modelLabelColumn, modelText, providerChainText, type ModelLabelColumn } from "./model-modal-text.js"
import type { ModelAssignmentItem, ModelModalState } from "./model-modal-types.js"
import { modalDisclosureMarker } from "../../components/modal/modal-disclosure.js"
import { scopeChromeColor } from "./model-modal-scope.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_FRAME_HORIZONTAL_INSET } from "../../components/modal/modal-frame.js"
import { MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { costBarText, fastSwitchOn, modelModalContentWidth, priceHeaderText, priceValueText, shownPrice } from "./model-modal-cost.js"
import { fastOfferText } from "../../../protocol/client/format.js"
import { wrapHintRows, wrapHints } from "../../terminal/hint-lines.js"
import { Button } from "../../components/controls/button.js"
import type { ModelOptionRow, ModelSelectionEffort } from "../../../protocol/auth/model-assignment-protocol-types.js"


const SEARCH_LABEL = "Search: "
const SEARCH_PLACEHOLDER = "type to filter"
const FAST_LABELS = { on: "[x] Fast", off: "[ ] Fast" } as const
/** The columns of the Fast switch: its label, the button's padding, and the gap before what Fast does. */
const FAST_SWITCH_WIDTH = displayWidth(FAST_LABELS.on) + 3
/** The rows of the model picker without the Fast switch, with four models in its list. */
const ROWS_WITHOUT_FAST = 22

interface ModelModalProps {
  state: ModelModalState
  onClose: () => void
  onSelect: (flatIndex: number) => void
  onToggleFast: () => void
}

export function ModelModal(props: ModelModalProps) {
  const { theme } = useTheme()
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()
  const [viewportHeight, setViewportHeight] = createSignal(0)
  const { modalWidth, listMaxHeight, termHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.model, { reservedRows: 17 })
  const title = createMemo(() => modalTitle(props.state))
  const context = createMemo(() => contextLine(props.state))
  const contextGap = createMemo(() => props.state.view.kind === "assignments")
  const description = createMemo(() => descriptionLine(props.state))
  const chromeColor = createMemo(() => scopeChromeColor(props.state.profileOwned ? "defaults" : props.state.scope, theme))
  const view = createMemo(() => props.state.view)
  const assignments = createMemo(() => props.state.assignmentItems)
  const options = createMemo(() => props.state.modelOptions)
  const auth = createMemo(() => props.state.auth)
  // One subscription for every row: a row reads a boolean, not the whole state.
  const workflowScope = createMemo(() => props.state.scope === "workflow")
  const rows = createMemo(() => {
    const current = view()
    if (current.kind === "assignments") return assignmentRows(assignments())
    return modelRows(options())
  })
  const rowKeys = createMemo(() => rows().map(rowKey))
  const rowCount = createMemo(() => rows().length)
  const cursorDisplayIndex = createMemo(() => selectedDisplayIndex(rows(), props.state))
  const scrollAnchorIndex = createMemo(() => selectedScrollAnchorIndex(rows(), props.state))
  const contentWidth = createMemo(() => modelModalContentWidth(modalWidth()))
  const footerWidth = createMemo(() => modalWidth() - MODAL_FRAME_HORIZONTAL_INSET)
  const markerKey = createMemo(() => markerKeyText(theme))
  const markerKeyFits = createMemo(() => footerWidth() >= displayWidth(SEARCH_LABEL + SEARCH_PLACEHOLDER) + styledWidth(markerKey()))
  const selectedModel = createMemo(() => props.state.view.kind === "models" ? props.state.modelOptions[props.state.cursor] : undefined)
  const selectedPrice = createMemo(() => { const option = selectedModel(); return option && shownPrice(option, props.state.pendingSpeed) })
  const fastOn = createMemo(() => { const option = selectedModel(); return option !== undefined && fastSwitchOn(option, props.state.pendingSpeed) })
  // The switch and its key come and go with the highlighted model, so the tallest of them keeps its lines (PI-INTERACTION-062).
  // On a short terminal the text beside the switch ends early, because the prices under it say the same.
  const fastHeight = createMemo(() => Math.min(Math.max(1, termHeight() - ROWS_WITHOUT_FAST), Math.max(0, ...options().map((option) => fastLines(option, contentWidth()).length))))
  const help = createMemo(() => modalHelpRows(props.state, modalWidth()))
  const helpHeight = createMemo(() => wrapHintRows(modalHelpRows(props.state, modalWidth(), fastHeight() > 0), footerWidth()).length)
  const showCost = createMemo(() => props.state.view.kind === "models" && !(props.state.loading && props.state.modelOptions.length === 0))

  useKeyedListScroll({ scrollbox: scrollboxRef, keys: rowKeys, cursor: cursorDisplayIndex, anchor: scrollAnchorIndex, height: viewportHeight })

  return (
    <OpaqueBox flexDirection="column" maxHeight={termHeight()} borderColor={chromeColor()} border={["top", "bottom", "left", "right"]} borderStyle="rounded" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} width={modalWidth()}>
      <box flexDirection="row" flexShrink={0} justifyContent="space-between">
        <text fg={chromeColor()} attributes={BOLD}>{title()}</text>
        <box selectable={false} onMouseDown={() => props.onClose()}><text selectable={false} fg={theme.textMuted}>x</text></box>
      </box>
      <Show when={context() || props.state.loading}>
        <box paddingTop={1} flexShrink={0}>
          <text ref={(el: TextRenderable) => { createEffect(() => { el.content = sectionHeadingContent(context(), props.state.loading, theme) }) }} wrapMode="word" />
        </box>
      </Show>
      <Show when={props.state.view.kind === "models"}>
        <box height={1} flexDirection="row" justifyContent="space-between">
          <text fg={props.state.query ? theme.text : theme.textMuted} flexShrink={1} minWidth={0} overflow="hidden" wrapMode="none">{SEARCH_LABEL}{props.state.query || SEARCH_PLACEHOLDER}</text>
          <Show when={markerKeyFits()}>
            <text ref={(el: TextRenderable) => { createEffect(() => { el.content = markerKey() }) }} flexShrink={0} wrapMode="none" />
          </Show>
        </box>
      </Show>
      <Show when={contextGap()}>
        <Show when={props.state.scopeChoices}>
          <box flexDirection="row" flexWrap="wrap">
            <For each={props.state.scopeChoices}>{(choice) =>
              <box selectable={false} onMouseDown={choice.select} backgroundColor={choice.selected ? theme.backgroundElement : undefined}>
                <text selectable={false} fg={choice.selected ? chromeColor() : theme.textMuted}>{` ${choice.label} `}</text>
              </box>
            }</For>
          </box>
        </Show>
        <box height={1} />
      </Show>

      <scrollbox
        ref={(el: ScrollBoxRenderable) => { setScrollboxRef(el) }}
        maxHeight={listMaxHeight()}
        minHeight={1}
        flexShrink={1}
        viewportOptions={{ paddingRight: 1, onSizeChange() { setViewportHeight(this.height) } }}
        verticalScrollbarOptions={{ paddingLeft: 1, trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
      >
        <Show when={rowCount() === 0}>
          <box paddingTop={1} paddingBottom={1}><text fg={theme.textMuted}>{emptyText(props.state)}</text></box>
        </Show>
        <For each={rowKeys()}>
          {(_key, index) => {
            // SAFETY: For owns an index into the keys derived from these same rows.
            const row = createMemo(() => rows()[index()]!)
            const isSelected = createMemo(() => rowSelected(row(), index(), props.state))
            const pendingEffort = createMemo(() => {
              const current = row()
              return current.kind === "model" && current.option.model !== null ? props.state.pendingEfforts.get(current.option.model) : undefined
            })
            const rowWidth = createMemo(() => rowContentWidth(row(), contentWidth()))
            const rowContent = createMemo(() => rowText(row(), isSelected(), theme, rowWidth(), auth(), pendingEffort(), workflowScope()))
            return (
              <box selectable={false} backgroundColor={isSelected() ? theme.backgroundElement : undefined} paddingLeft={rowPaddingLeft(row())} paddingRight={1} onMouseDown={() => selectRow(row(), index(), props.onSelect)}>
                <text selectable={false} ref={(el: TextRenderable) => { createEffect(() => { el.content = rowContent() }) }} overflow="hidden" wrapMode="none" />
              </box>
            )
          }}
        </For>
      </scrollbox>

      <Show when={showCost()}>
        <box height={1} />
        <Show when={fastHeight() > 0}>
          <box height={fastHeight()} overflow="hidden" paddingLeft={2} flexDirection="row" gap={1}>
            <Show when={selectedModel()?.fast}>
              <Button label={fastOn() ? FAST_LABELS.on : FAST_LABELS.off} onPress={props.onToggleFast} />
              <text fg={theme.textMuted} wrapMode="none">{fastLines(selectedModel(), contentWidth()).join("\n")}</text>
            </Show>
          </box>
        </Show>
        <box paddingLeft={2} flexDirection="column" flexShrink={0}>
          <Show when={props.state.highestInputPrice > 0}>
            <text ref={(el: TextRenderable) => { createEffect(() => { el.content = costBarText(selectedPrice()?.input, props.state.highestInputPrice, theme, contentWidth()) }) }} overflow="hidden" wrapMode="none" />
          </Show>
          <text ref={(el: TextRenderable) => { createEffect(() => { el.content = priceHeaderText(theme) }) }} overflow="hidden" wrapMode="none" />
          <text ref={(el: TextRenderable) => { createEffect(() => { el.content = priceValueText(selectedPrice(), theme) }) }} overflow="hidden" wrapMode="none" />
        </box>
      </Show>

      <Show when={showCost()} fallback={<box paddingTop={1}><ModalFooter rows={[description()]} align="left" width={footerWidth()} /></box>}>
        <box paddingTop={1} paddingLeft={2} flexShrink={0}>
          <text ref={(el: TextRenderable) => { createEffect(() => { el.content = providerChainText(selectedModel()?.providers ?? [], theme) }) }} wrapMode="word" />
        </box>
        <Show when={description()}><box paddingTop={1} flexShrink={0}><ModalFooter rows={[description()]} align="left" width={footerWidth()} /></box></Show>
      </Show>
      <box paddingTop={1} flexShrink={0}><ModalFooter rows={help()} width={footerWidth()} lines={helpHeight()} /></box>
    </OpaqueBox>
  )
}

/** What Fast does for a model, wrapped beside its switch. Empty for a model that does not offer Fast. */
function fastLines(option: ModelOptionRow | undefined, width: number): readonly string[] {
  if (option?.fast === undefined) return []
  return wrapHints(fastOfferText({ fast: option.fast, cost: option.cost }).split(" "), width - FAST_SWITCH_WIDTH, " ")
}

type ModalRow =
  | { kind: "assignment"; item: ModelAssignmentItem; labelWidth: number }
  | { kind: "model-tier"; tier: ModelOptionTier }
  | { kind: "model"; index: number; option: ModelOptionRow; column: ModelLabelColumn }

type ModelOptionTier = NonNullable<ModelModalState["modelOptions"][number]["tier"]>

function rowKey(row: ModalRow, index: number): string {
  if (row.kind === "model") return `model:${row.option.model ?? "inherit"}`
  if (row.kind === "model-tier") return `tier:${row.tier}`
  const item = row.item
  if (item.kind === "available") return item.kind
  if (item.kind === "assignment") return `role:${item.row.slot.roleId}`
  if (item.kind === "heading") return `heading:${item.title}`
  return `spacer:${index}`
}

function assignmentRows(items: readonly ModelAssignmentItem[]): ModalRow[] {
  const rowIndent = (item: ModelAssignmentItem): number => item.depth * 2
  const labelWidth = Math.max(
    12,
    ...items.map((item) => item.kind === "assignment" ? displayWidth(item.row.label) + rowIndent(item) : 0),
  )
  return items.map((item) => ({
    kind: "assignment",
    item,
    labelWidth: item.kind === "assignment" ? labelWidth - rowIndent(item) : labelWidth,
  }))
}

function modelRows(options: readonly ModelOptionRow[]): ModalRow[] {
  const rows: ModalRow[] = []
  // One label column for the whole list, so every effort meter starts in the
  // same column and the rows read as a table.
  const column = modelLabelColumn(options)
  let previousTier: ModelOptionTier | undefined
  for (const [index, option] of options.entries()) {
    if (option.tier && option.tier !== previousTier) {
      rows.push({ kind: "model-tier", tier: option.tier })
      previousTier = option.tier
    }
    rows.push({ kind: "model", index, option, column })
  }
  return rows
}

function selectedDisplayIndex(rows: readonly ModalRow[], state: ModelModalState): number {
  const index = rows.findIndex((row, displayIndex) => rowSelected(row, displayIndex, state))
  return index >= 0 ? index : 0
}

function selectedScrollAnchorIndex(rows: readonly ModalRow[], state: ModelModalState): number {
  const selected = selectedDisplayIndex(rows, state)
  return rows[selected - 1]?.kind === "model-tier" ? selected - 1 : selected
}

function rowSelected(row: ModalRow, displayIndex: number, state: ModelModalState): boolean {
  if (row.kind === "model-tier") return false
  if (row.kind === "model") return state.cursor === row.index
  if (row.item.kind === "spacer") return false
  return state.cursor === displayIndex
}

function rowPaddingLeft(row: ModalRow): number {
  if (row.kind === "model-tier") return 0
  if (row.kind !== "assignment") return 2
  const item = row.item
  if (item.kind === "spacer") return 0
  if (item.kind !== "assignment") return 2 + item.depth * 2
  return 2 + item.depth * 2
}

function rowContentWidth(row: ModalRow, contentWidth: number): number {
  return Math.max(24, contentWidth + 2 - rowPaddingLeft(row))
}

function selectRow(row: ModalRow, displayIndex: number, onSelect: (flatIndex: number) => void): void {
  if (row.kind === "model-tier") return
  if (row.kind === "model") {
    onSelect(row.index)
    return
  }
  if (!isSelectableItem(row.item)) return
  onSelect(displayIndex)
}

function emptyText(state: ModelModalState): string {
  if (state.view.kind === "models") return state.loading ? "Loading models..." : state.query ? "No matching models." : "No models available."
  return state.loading ? "Loading model assignments..." : state.workflowEmpty ?? "No model assignments found."
}

function rowText(row: ModalRow, selected: boolean, theme: TuiTheme, width: number, auth: ModelModalState["auth"], pendingEffort?: ModelSelectionEffort, workflow = false): StyledText {
  if (row.kind === "assignment") return assignmentText(row.item, selected, theme, row.labelWidth, width, auth, workflow)
  if (row.kind === "model-tier") return tierText(row.tier, theme)
  if (row.kind === "model") {
    return modelText(row.option, selected, theme, width, row.column, pendingEffort)
  }
  return new StyledText([])
}

function tierText(tier: ModelOptionTier, theme: TuiTheme): StyledText {
  return new StyledText([
    stBold(stFg(theme.textMuted)(` ${tierLabel(tier)}`)),
  ])
}

/** An assignment row. A row of a workflow run's settings also names who set
 *  its pair: the person, or the workflow with the profile under it. */
function assignmentText(item: ModelAssignmentItem, selected: boolean, theme: TuiTheme, labelWidth: number, width: number, auth: ModelModalState["auth"], workflow: boolean): StyledText {
  if (item.kind === "available") {
    const label = `${selected ? ">" : " "} ${KERNEL_COMMAND_NAMES.available} ›`
    return new StyledText([
      stBold(stFg(theme.primary)(label)),
      stFg(theme.textMuted)(truncateToWidth(`  ${item.target}`, width - displayWidth(label))),
    ])
  }
  if (item.kind === "spacer") return new StyledText([stFg(theme.textSubtle)(" ")])
  if (item.kind === "heading") return new StyledText([stBold(stFg(theme.textMuted)(` ${item.title}`))])
  const markerWidth = item.disclosure === undefined ? 0 : 2
  const labelStyle = item.row.slot.roleId === "chat" ? "heading" : "plain"
  if (workflow) {
    const owner = item.row.modelSource === "explicit" ? " · set by you" : " · set by workflow"
    const text = modelAssignmentText({ ...item.row, matchesInheritedPair: false }, selected, theme, labelWidth, width - displayWidth(owner), labelStyle, auth)
    return new StyledText([...text.chunks, stFg(item.row.modelSource === "explicit" ? theme.primary : theme.textMuted)(owner)])
  }
  const text = modelAssignmentText(item.row, selected, theme, labelWidth, width - markerWidth, labelStyle, auth)
  if (item.disclosure === undefined) return text
  return new StyledText([
    ...text.chunks,
    stFg(selected ? theme.primary : theme.textMuted)(` ${modalDisclosureMarker(item.disclosure)}`),
  ])
}

function tierLabel(tier: ModelOptionTier): string {
  if (tier === "default") return "Default"
  if (tier === "powerful") return "Powerful"
  if (tier === "mid") return "Mid"
  return "Cheap"
}


function styledWidth(text: StyledText): number {
  return text.chunks.reduce((total, chunk) => total + displayWidth(chunk.text), 0)
}

function sectionHeadingContent(text: string, loading: boolean, theme: TuiTheme): StyledText {
  const chunks: TextChunk[] = []
  if (text) chunks.push(stBold(stFg(theme.textMuted)(text)))
  if (loading) chunks.push(stFg(theme.textSubtle)(text ? " · loading" : "loading"))
  return new StyledText(chunks)
}
