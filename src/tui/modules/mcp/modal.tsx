/** @jsxImportSource @opentui/solid */

import { StyledText, fg as stFg, type TextRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { MCP_DESCRIPTION_FIELD, MCP_DESCRIPTION_LIMIT, mcpClientAction, mcpClientDetail, mcpClientReason, mcpDescriptionLabel, mcpDescriptionProblem, mcpEnabledAction, mcpProjectEnabledAction, mcpRemovable, mcpRemovalConfirmation, mcpRepairAction, mcpScopeDetail, mcpStateLine, type McpStatusRow, MCP_CLAUDE_AI_CONNECTORS, MCP_COMMAND_NAME } from "../../../protocol/modules/mcp.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../../components/modal/modal-frame.js"
import { ModuleView } from "../../components/modal/reading-view.js"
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
  const footerRows = () => [props.list.description() ? "enter save · esc cancel" : review() ? "↑↓ scroll · ←→/tab select · enter choose · esc cancel" : props.list.pending() ? "esc close" : "↑↓ select · pgup/pgdn page · u connectors · esc close"]
  const { modalWidth, listMaxHeight } = useModalDimensions(72, { footerRows, maxHeight: Number.MAX_SAFE_INTEGER })
  const rows = () => props.list.rows()
  const cursor = () => props.list.cursor()
  const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
  const removal = createMemo(() => {
    const state = review()
    return state ? mcpRemovalConfirmation(state.row, props.list.project()) : undefined
  })
  const menu = createMemo(() => {
    const row = props.list.selected()
    return row && !review() && !props.list.description() ? menuActions(row, props.list) : []
  })
  const keyWidth = () => Math.max(0, ...menu().map((action) => displayWidth(action.key)))
  const reason = createMemo(() => { const row = props.list.selected(); return row && !review() ? mcpClientReason(row) : undefined })
  const wrappedLines = useWrappedLineCount()
  const rowWidth = () => contentWidth() - 5
  const facts = (row: McpStatusRow) => [mcpScopeDetail(row, props.list.project()), mcpClientDetail(row)].filter(Boolean).join(" · ")
  const contentWidth = () => Math.max(1, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET)
  /** The room of the refusal of a long description, held while there is none, so that no line moves when it shows. */
  const problemHeight = () => wrappedLines(mcpDescriptionProblem("x".repeat(MCP_DESCRIPTION_LIMIT + 1)) ?? "", contentWidth())
  const editTitle = () => `${MCP_DESCRIPTION_FIELD.title}: ${props.list.description()?.name}`
  /** What the description field takes from the list: a blank line, its title and detail, a box of three lines, the refusal
   *  and the buttons. */
  const panelHeight = () => props.list.description()
    ? 5 + wrappedLines(editTitle(), contentWidth()) + wrappedLines(MCP_DESCRIPTION_FIELD.detail, contentWidth()) + problemHeight() : 0
  /** The switch line, its description word-wrapped under the label (`modalWidth() - 11` columns), and one blank line. */
  const switchHeight = () => 2 + wrappedLines(MCP_CLAUDE_AI_CONNECTORS.description, Math.max(1, modalWidth() - 11))
  useListSelectionReveal({
    get controller() { return props.list.rowsScroll },
    viewport,
    revision: () => props.list.navigationRevision(),
    layout: () => [rows(), menu().length, panelHeight(), switchHeight(), modalWidth(), listMaxHeight()],
    elements: (scroll) => rows()?.flatMap((row) => { const element = scroll.content.findDescendantById(`mcp:${row.name}`); return element ? [element] : [] }) ?? [],
    selected: (scroll) => {
      const row = props.list.selected()
      return row && scroll.content.findDescendantById(`mcp:${row.name}`)
    },
  })
  return (
    <ModalFrame title={MCP_COMMAND_NAME} width={modalWidth()} busy={props.list.pending()} onClose={props.list.close}>
      <box height={1} />
      <box visible={!review()}>
        <ModuleView of={rows()} what="MCP servers">{(servers) => <>
          <Show when={servers().length > 0} fallback={<text fg={theme.textMuted}>No MCP servers configured.</text>}>
            <scrollbox ref={(element: ScrollBoxRenderable) => { setViewport(element); onCleanup(() => setViewport(undefined)) }} maxHeight={Math.max(2, listMaxHeight() - switchHeight() - panelHeight())} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: false }}>
              <Key each={servers()} by="name">{(row, index) => <box id={`mcp:${row().name}`} flexShrink={0}>
                <McpRow row={row()} active={cursor() === index()} width={rowWidth()} onSelect={() => props.list.repair(index())} />
                <Show when={facts(row())}>{(text) => <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="word">{text()}</text></box>}</Show>
                <Show when={row().description}>{(text) => <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="word">{cursor() === index() ? text() : truncateToWidth(text(), modalWidth() - 10)}</text></box>}</Show>
                <Show when={cursor() === index() && reason()}>{(text) => <box paddingLeft={4}><text fg={theme.textMuted} wrapMode="word">{text()}</text></box>}</Show>
                <Show when={cursor() === index()}>
                  <Key each={menu()} by="key">{(action) => <McpActionLine action={action()} keyWidth={keyWidth()} waits={props.list.pending() !== undefined} />}</Key>
                </Show>
              </box>}</Key>
            </scrollbox>
          </Show>
          <box height={1} />
          <ClaudeAiConnectorsLine on={props.list.claudeAiConnectors() === true} waits={props.list.pending() !== undefined} onToggle={props.list.toggleClaudeAiConnectors} />
          <box paddingLeft={5}><text fg={theme.textMuted} wrapMode="word">{MCP_CLAUDE_AI_CONNECTORS.description}</text></box>
        </>}</ModuleView>
      </box>
      <Show when={review()}>{(state) => <box>
        <text fg={theme.text} wrapMode="word">{removal()?.title}</text>
        <scrollbox ref={props.list.attachReview} maxHeight={listMaxHeight() - 2} contentOptions={{ minHeight: 0 }}>
          <text flexShrink={0} fg={theme.textMuted} wrapMode="word">{removal()?.message}</text>
        </scrollbox>
        <box flexDirection="row" gap={1}>
          <Button label="Cancel" focused={state().focus === 0} onPress={props.list.cancel} />
          <Button label="Remove" focused={state().focus === 1} onPress={props.list.confirm} />
        </box>
      </box>}</Show>
      <Show when={props.list.description()}>{(edit) => <box paddingTop={1}>
        <text fg={theme.text} wrapMode="word">{editTitle()}</text>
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
 *  hugs the text so it never reads as the selected server row. While another action runs the line stays, dimmed. */
function McpActionLine(props: { action: McpMenuAction; keyWidth: number; waits: boolean }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return (
    <box paddingLeft={3} flexDirection="row">
      <box flexDirection="row" paddingLeft={1} paddingRight={1} selectable={false} backgroundColor={props.waits ? undefined : hover.background()}
        {...hover.handlers} onMouseDown={() => props.action.run()}>
        <text selectable={false} flexShrink={0} fg={props.waits ? theme.textMuted : theme.primary} attributes={BOLD}>{props.action.key.padEnd(props.keyWidth + 2)}</text>
        <text selectable={false} minWidth={0} flexShrink={1} wrapMode="word" fg={props.waits ? theme.textMuted : props.action.destructive ? theme.error : theme.text}>{props.action.label}</text>
      </box>
    </box>
  )
}

/** The account switch for claude.ai connectors: its key, its label, and its state, which a click also toggles. */
function ClaudeAiConnectorsLine(props: { on: boolean; waits: boolean; onToggle: () => void }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return (
    <box paddingLeft={1} flexDirection="row">
      <box flexDirection="row" paddingLeft={1} paddingRight={1} selectable={false} backgroundColor={props.waits ? undefined : hover.background()}
        {...hover.handlers} onMouseDown={() => props.onToggle()}>
        <text selectable={false} flexShrink={0} fg={props.waits ? theme.textMuted : theme.primary} attributes={BOLD}>{"u  "}</text>
        <text selectable={false} wrapMode="none" overflow="hidden" fg={props.waits ? theme.textMuted : theme.text}>{`${MCP_CLAUDE_AI_CONNECTORS.label}  `}</text>
        <text selectable={false} flexShrink={0} fg={props.on && !props.waits ? theme.success : theme.textMuted}>{props.on ? "On" : "Off"}</text>
      </box>
    </box>
  )
}

function McpRow(props: { row: McpStatusRow; active: boolean; width: number; onSelect: () => void }) {
  const { theme } = useTheme()
  const content = createMemo(() => rowContent(props.row, props.active, props.width, theme))
  return (
    <box flexDirection="row" selectable={false} backgroundColor={props.active ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect()}>
      <text width={2} flexShrink={0} fg={theme.primary}>{props.active ? "> " : "  "}</text>
      <text flexGrow={1} minWidth={0} ref={(element: TextRenderable) => { createEffect(() => { element.content = content() }) }} overflow="hidden" wrapMode="word" />
    </box>
  )
}

function rowContent(row: McpStatusRow, active: boolean, width: number, theme: TuiTheme): StyledText {
  const name = stFg(active ? theme.primary : theme.textMuted)(row.name)
  const detail = mcpStateLine(row)
  if (!detail) return new StyledText([name])
  const gap = width - displayWidth(row.name) - displayWidth(detail)
  return new StyledText([
    name,
    stFg(theme.text)(gap > 0 ? " ".repeat(gap) : "\n"),
    stFg(row.status === "ready" ? theme.success : row.status === "failed" || row.status === "needs_auth" ? theme.warning : theme.textMuted)(detail),
  ])
}
