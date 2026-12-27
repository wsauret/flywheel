/** @jsxImportSource @opentui/solid */

import { StyledText, fg as stFg, type TextRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { MCP_DESCRIPTION_FIELD, MCP_DESCRIPTION_LIMIT, mcpClientAction, mcpClientDetail, mcpClientReason, mcpDescriptionLabel, mcpDescriptionProblem, mcpEnabledAction, mcpProjectEnabledAction, mcpRemovable, mcpRemovalConfirmation, mcpRepairAction, mcpScopeDetail, type McpStatusRow, MCP_CLAUDE_AI_CONNECTORS, MCP_COMMAND_NAME } from "../../../protocol/modules/mcp.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../../components/modal/modal-frame.js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import { useTheme } from "../../context/theme.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { useHoverHighlight } from "../../components/controls/use-hover-highlight.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import type { McpList } from "./list.js"

/** Scoped server management uses protocol rows and opening-owned review state. */
export function McpModal(props: { list: McpList }) {
  const { theme } = useTheme()
  const review = () => props.list.review()
  const footerRows = () => [props.list.description() ? "enter save · esc cancel" : review() ? "←→/tab select · enter choose · esc cancel" : props.list.pending() ? "esc/q close" : "↑↓/j/k navigate · u connectors · esc/q close"]
  const { modalWidth, listMaxHeight } = useModalDimensions(72, { footerRows })
  const rows = () => props.list.rows()
  const cursor = () => props.list.cursor()
  const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
  const removal = createMemo(() => {
    const state = review()
    return state ? mcpRemovalConfirmation({ ...state.row, name: truncateToWidth(state.row.name, modalWidth() - 18) }, props.list.project()) : undefined
  })
  const menu = createMemo(() => {
    const row = props.list.selected()
    return row && !review() && !props.list.description() && !props.list.pending() ? menuActions(row, props.list) : []
  })
  const keyWidth = () => Math.max(0, ...menu().map((action) => displayWidth(action.key)))
  /** Why the selected server connects through Claude; it word-wraps inside the row indent, `modalWidth() - 10` columns. */
  const reason = createMemo(() => { const row = props.list.selected(); return row && !review() ? mcpClientReason(row) : undefined })
  const wrappedLines = useWrappedLineCount()
  const rowWidth = () => modalWidth() - 9
  const errorExtraLines = createMemo(() => {
    const row = props.list.selected()
    if (!row?.error) return 0
    const { left, gap, detail } = rowParts(row, true, rowWidth())
    return wrappedLines(left + gap + detail, Math.max(1, rowWidth())) - 1
  })
  const reasonHeight = () => { const text = reason(); return text === undefined ? 0 : wrappedLines(text, Math.max(1, modalWidth() - 10)) }
  /** Each description takes one line under its server's facts, and the selected one all of its lines. */
  const descriptionHeight = () => {
    const lines = (rows() ?? []).filter((row) => row.description).length
    const text = props.list.selected()?.description
    return text ? lines - 1 + wrappedLines(text, Math.max(1, modalWidth() - 10)) : lines
  }
  const contentWidth = () => Math.max(1, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET)
  /** The room of the refusal of a long description, held while there is none, so that no line moves when it shows. */
  const problemHeight = () => wrappedLines(mcpDescriptionProblem("x".repeat(MCP_DESCRIPTION_LIMIT + 1)) ?? "", contentWidth())
  /** What a question or the description field takes from the list. The field has a blank line, its title and detail, a
   *  box of three lines, the refusal and the buttons. */
  const panelHeight = () => review() ? 8 : props.list.description() ? 6 + wrappedLines(MCP_DESCRIPTION_FIELD.detail, contentWidth()) + problemHeight() : 0
  /** The switch line, its description word-wrapped under the label (`modalWidth() - 11` columns), and one blank line. */
  const switchHeight = () => 2 + wrappedLines(MCP_CLAUDE_AI_CONNECTORS.description, Math.max(1, modalWidth() - 11))
  useListSelectionReveal({
    viewport,
    revision: () => props.list.navigationRevision(),
    layout: () => [rows(), menu().length, errorExtraLines(), reasonHeight(), descriptionHeight(), switchHeight(), modalWidth(), listMaxHeight()],
    elements: (scroll) => rows()?.flatMap((row) => { const element = scroll.content.findDescendantById(`mcp:${row.name}`); return element ? [element] : [] }) ?? [],
    reveal: (scroll) => {
      const row = props.list.selected()
      if (!row) return false
      scroll.scrollChildIntoView(`mcp:${row.name}`)
      return true
    },
  })
  return (
    <ModalFrame title={MCP_COMMAND_NAME} width={modalWidth()} onClose={props.list.close}>
      <box height={1} />
      <Show when={rows()} fallback={<text fg={theme.textMuted}>Loading MCP servers...</text>}>{(servers) => <>
      <ClaudeAiConnectorsLine on={props.list.claudeAiConnectors() === true} onToggle={props.list.toggleClaudeAiConnectors} />
      <box paddingLeft={5}><text fg={theme.textMuted} wrapMode="word">{MCP_CLAUDE_AI_CONNECTORS.description}</text></box>
      <box height={1} />
      <Show when={servers().length > 0} fallback={<text fg={theme.textMuted}>No MCP servers configured.</text>}>
        <scrollbox ref={setViewport} height={Math.min(Math.max(2, listMaxHeight() - switchHeight() - panelHeight()), servers().length * 2 + errorExtraLines() + descriptionHeight() + reasonHeight() + menu().length)} scrollbarOptions={{ visible: false }}>
          <Key each={servers()} by="name">{(row, index) => <box id={`mcp:${row().name}`}>
            <McpRow row={row()} active={cursor() === index()} width={rowWidth()} onSelect={() => { props.list.select(index()); props.list.repair() }} />
            <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="none" overflow="hidden">{[mcpClientDetail(row()), mcpScopeDetail(row())].filter((part) => part !== undefined).join(" · ")}</text></box>
            <Show when={row().description}>{(text) => <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="word">{cursor() === index() ? text() : truncateToWidth(text(), modalWidth() - 10)}</text></box>}</Show>
            <Show when={cursor() === index() && reason()}>{(text) => <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="word">{text()}</text></box>}</Show>
            <Show when={cursor() === index()}>
              <Key each={menu()} by="key">{(action) => <McpActionLine action={action()} keyWidth={keyWidth()} />}</Key>
            </Show>
          </box>}</Key>
        </scrollbox>
      </Show>
      </>}</Show>
      <Show when={props.list.pending()}>{(pending) => <text fg={theme.textMuted} wrapMode="none" overflow="hidden">{pending()}</text>}</Show>
      <Show when={review()}>{(state) => <box paddingTop={1}>
        <text fg={theme.text} wrapMode="word">{removal()?.title}</text>
        <text fg={theme.textMuted} wrapMode="word">{removal()?.message}</text>
        <box flexDirection="row" gap={1}>
          <Button label="Cancel" focused={state().focus === 0} onPress={props.list.cancel} />
          <Button label="Remove" focused={state().focus === 1} onPress={props.list.confirm} />
        </box>
      </box>}</Show>
      <Show when={props.list.description()}>{(edit) => <box paddingTop={1}>
        <text fg={theme.text} wrapMode="none" overflow="hidden">{`${MCP_DESCRIPTION_FIELD.title}: ${edit().name}`}</text>
        <text fg={theme.textMuted} wrapMode="word">{MCP_DESCRIPTION_FIELD.detail}</text>
        <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1}>
          <ControlledTextField presentation={edit().presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} width={Math.max(1, contentWidth() - 4)} textColor={theme.text} />
        </box>
        <text height={problemHeight()} fg={theme.error} wrapMode="word">{edit().problem ?? " "}</text>
        <box flexDirection="row" gap={1}>
          <Button label="Cancel" onPress={props.list.cancelDescription} />
          <Button label="Save" focused disabled={edit().problem !== undefined} onPress={props.list.saveDescription} />
        </box>
      </box>}</Show>
      <box paddingTop={1}><ModalFooter rows={footerRows()} /></box>
    </ModalFrame>
  )
}

interface McpMenuAction {
  readonly key: string
  readonly label: string
  readonly destructive: boolean
  readonly run: () => void
}

function menuActions(row: McpStatusRow, list: McpList): readonly McpMenuAction[] {
  const project = mcpProjectEnabledAction(row, list.project())
  const client = mcpClientAction(row)
  const description = mcpDescriptionLabel(row)
  const action = mcpRepairAction(row)
  const repair = action === undefined ? undefined : { key: action.kind === "reconnect" ? "enter/r" : "enter", label: action.label }
  return [
    ...(repair ? [{ ...repair, destructive: false, run: list.repair }] : []),
    { key: "e", label: mcpEnabledAction(row, list.project()).label, destructive: false, run: () => list.setEnabled() },
    ...(project ? [{ key: "p", label: project.label, destructive: false, run: () => list.setEnabled(true) }] : []),
    ...(client ? [{ key: "c", label: client.label, destructive: false, run: list.setClient }] : []),
    ...(description ? [{ key: "t", label: description, destructive: false, run: list.describe }] : []),
    ...(mcpRemovable(row) ? [{ key: "d", label: "Remove", destructive: true, run: list.remove }] : []),
  ]
}

/** One menu line: the key column aligns across lines, and the hover highlight
 *  hugs the text so it never reads as the selected server row. */
function McpActionLine(props: { action: McpMenuAction; keyWidth: number }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return (
    <box paddingLeft={3} flexDirection="row">
      <box flexDirection="row" paddingLeft={1} paddingRight={1} selectable={false} backgroundColor={hover.background()}
        {...hover.handlers} onMouseDown={() => props.action.run()}>
        <text selectable={false} flexShrink={0} fg={theme.primary} attributes={BOLD}>{props.action.key.padEnd(props.keyWidth + 2)}</text>
        <text selectable={false} wrapMode="none" overflow="hidden" fg={props.action.destructive ? theme.error : theme.text}>{props.action.label}</text>
      </box>
    </box>
  )
}

/** The account switch for claude.ai connectors: its key, its label, and its state, which a click also toggles. */
function ClaudeAiConnectorsLine(props: { on: boolean; onToggle: () => void }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return (
    <box paddingLeft={1} flexDirection="row">
      <box flexDirection="row" paddingLeft={1} paddingRight={1} selectable={false} backgroundColor={hover.background()}
        {...hover.handlers} onMouseDown={() => props.onToggle()}>
        <text selectable={false} flexShrink={0} fg={theme.primary} attributes={BOLD}>{"u  "}</text>
        <text selectable={false} wrapMode="none" overflow="hidden" fg={theme.text}>{`${MCP_CLAUDE_AI_CONNECTORS.label}  `}</text>
        <text selectable={false} flexShrink={0} fg={props.on ? theme.success : theme.textMuted}>{props.on ? "on" : "off"}</text>
      </box>
    </box>
  )
}

function McpRow(props: { row: McpStatusRow; active: boolean; width: number; onSelect: () => void }) {
  const { theme } = useTheme()
  const content = createMemo(() => rowContent(props.row, props.active, props.width, theme))
  return (
    <box selectable={false} backgroundColor={props.active ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect()}>
      <text ref={(element: TextRenderable) => { createEffect(() => { element.content = content() }) }} overflow="hidden" wrapMode={props.active && props.row.error ? "word" : "none"} />
    </box>
  )
}

function rowParts(row: McpStatusRow, active: boolean, width: number) {
  const left = `${active ? ">" : " "} ${truncateToWidth(row.name, Math.floor((width - 3) / 2))}`
  const statusDetail = row.status === "needs_auth" ? "authentication required" : row.error ? `${row.status}: ${row.error}` : `${row.status.padEnd(8)} ${toolsField(row.toolCount)}`
  const detail = active && row.error ? statusDetail : truncateToWidth(statusDetail, width - displayWidth(left) - 1)
  const gap = " ".repeat(Math.max(1, width - displayWidth(left) - displayWidth(detail)))
  return { left, gap, detail }
}

function rowContent(row: McpStatusRow, active: boolean, width: number, theme: TuiTheme): StyledText {
  const { left, gap, detail } = rowParts(row, active, width)
  return new StyledText([
    stFg(active ? theme.primary : theme.textMuted)(left),
    stFg(theme.text)(gap),
    stFg(row.status === "ready" ? theme.success : row.status === "failed" || row.status === "needs_auth" ? theme.warning : theme.textMuted)(detail),
  ])
}

/** Fixed-width count and unit so the status column aligns across rows; the
 *  singular form pads with a trailing space to keep the right edge stable. */
function toolsField(count: number): string {
  return `${String(count).padStart(3)} tool${count === 1 ? " " : "s"}`
}
