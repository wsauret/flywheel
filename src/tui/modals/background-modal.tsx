/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { agentResultColor } from "@tui/context/theme/readable-theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createMemo, createSignal, For, Match, Show, Switch, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { useListSelectionReveal } from "../components/modal/scroll/use-list-selection-reveal.js"
import { BACKGROUND_TABS, type BackgroundTab } from "../../protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../protocol/session/background-index-protocol-types.js"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../components/modal/modal-frame.js"
import { displayWidth, truncateToWidth, useWrappedLineCount, wrapToWidth } from "../terminal/text.js"
import { agentsFooter, commandsFooter, MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../components/modal/modal-copy.js"
import { ModalFooter } from "../components/modal/modal-footer.js"
import { useHoverHighlight } from "../components/controls/use-hover-highlight.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"
import { childCancelConfirmation } from "../../protocol/client/work/session-controls.js"
import type { BackgroundListRow, BackgroundTabView, CancelQuestion } from "./background-list.js"
import { ChildCancelQuestion } from "./child-cancel-confirmation.js"
import { BOLD } from "../terminal/text-attributes.js"
import { MARKS, markColor, RAILS } from "../components/activity/background-mark.js"

interface BackgroundModalProps {
  tab: BackgroundTab
  view: (tab: BackgroundTab) => BackgroundTabView
  /** Undefined while collapsed; an empty tail means that no output came yet. */
  tail: (rowId: string) => readonly string[] | undefined
  /** Whether Space shows or hides the output of `row`. */
  togglesOutput: (row: BackgroundWorkRow) => boolean
  onClose: () => void
  onRowClick: (rowIndex: number) => void
  onStopClick: (rowIndex: number) => void
  onTab: (tab: BackgroundTab) => void
  /** The child whose Cancel the list asks about, by name. The question
   *  takes the place of the footer, so the list stays as it was. */
  cancelQuestion?: CancelQuestion | undefined
  onCancelAnswer: (confirmed: boolean) => void
}

/** The rows of the frame, the blank line under its title, and the one above its footer. */
const RESERVED_ROWS = 7
/** From this content width, the state stands in a column of its own. */
const WIDE_CONTENT = 72
const STATE_COLUMN_SHARE = 0.43
/** The columns of the highlight mark, and of a state mark with its space. */
const MARK_WIDTH = 2

const RAIL_WIDTH = 3

function StopControl(props: { label: "Stop" | "Cancel"; onPress: () => void }) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      height={1}
      flexShrink={0}
      selectable={false}
      backgroundColor={hover.hovered() ? theme.backgroundElement : undefined}
      {...hover.handlers}
      onMouseDown={(event) => {
        event.stopPropagation()
        props.onPress()
      }}
    >
      <text selectable={false} fg={hover.hovered() ? theme.error : theme.textMuted}>{props.label}</text>
    </box>
  )
}

/** The tabs stand where the title of another modal does. */
function Tabs(props: { tab: BackgroundTab; count: (tab: BackgroundTab) => number; onTab: (tab: BackgroundTab) => void }) {
  const { theme } = useTheme()
  return (
    <box flexDirection="row" gap={4}>
      <For each={BACKGROUND_TABS}>{({ id: tab, label }) => (
        <box flexDirection="row" gap={1} flexShrink={0} selectable={false} onMouseDown={() => props.onTab(tab)}>
          <text selectable={false} fg={props.tab === tab ? theme.primary : theme.textMuted} attributes={props.tab === tab ? BOLD : undefined}>{label}</text>
          <text selectable={false} fg={theme.textMuted}>{String(props.count(tab))}</text>
        </box>
      )}</For>
    </box>
  )
}

export function BackgroundModal(props: BackgroundModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight, footerLines } = useModalDimensions(MODAL_FRAME_WIDTHS.background, {
    reservedRows: RESERVED_ROWS, footerVariants: () => MODAL_CONTROL_COPY.background.map((row) => [row]),
  })
  const contentWidth = () => modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
  const resultColor = createMemo(() => agentResultColor(theme))
  const footer = createMemo(() => {
    const view = props.view(props.tab)
    const item = view.rows[view.cursor]
    if (item?.kind === "action") return `enter ${item.hint} · ${agentsFooter()}`
    if (props.tab === "agents") return agentsFooter(item?.kind === "agent" ? { stops: item.entry.row.stop !== undefined } : item?.kind === "more" ? { more: item.label } : undefined)
    if (item?.kind === "more") return `enter ${item.label.toLowerCase()} · ${commandsFooter()}`
    return commandsFooter(item?.kind === "command" ? { stops: item.row.stop !== undefined, output: props.togglesOutput(item.row) } : undefined)
  })
  const wrappedLineCount = useWrappedLineCount()
  // A Cancel question takes the footer's place with its title, its detail,
  // its buttons, and a blank line before each of the last two, so the list
  // gives up what the question takes beyond the footer and the frame stays
  // on screen.
  const listHeight = () => {
    const question = props.cancelQuestion
    if (question === undefined) return listMaxHeight()
    const copy = childCancelConfirmation(question.name, question)
    const width = contentWidth()
    const buttons = displayWidth(` ${copy.confirmLabel} y   ${copy.keepLabel} esc `) > width ? 2 : 1
    const questionLines = wrappedLineCount(copy.title, width) + wrappedLineCount(copy.detail, width) + 2 + buttons
    return Math.max(1, listMaxHeight() - (questionLines - footerLines()))
  }

  /** An agent: its title, its result and its facts beside the line that joins it to its parent. */
  function Agent(row: { readonly item: Extract<BackgroundListRow, { kind: "agent" }>; readonly selected: boolean }) {
    const wide = () => contentWidth() >= WIDE_CONTENT
    const stateWidth = () => wide() ? Math.floor(contentWidth() * STATE_COLUMN_SHARE) : 0
    const titleWidth = () => Math.max(1, contentWidth() - stateWidth() - RAIL_WIDTH * row.item.entry.rails.length - 2 * MARK_WIDTH - 1)
    const result = createMemo((): readonly string[] => {
      const text = row.item.words.result
      if (text === undefined) return []
      const [first = "", ...rest] = wrapToWidth(text, titleWidth())
      return rest.length === 0 ? [first] : [first, truncateToWidth(rest.join(" "), titleWidth(), "…")]
    })
    const facts = createMemo((): readonly string[] => {
      const { kind, persona, state, failed, active, model } = row.item.words
      // The result takes the room that the model had on a line of its own.
      const lines = wide() ? [[kind, persona, failed, active, model]] : result().length > 0 ? [[kind, persona, state, model]] : [[kind, persona, state, failed], [active, model]]
      return lines.map((parts) => parts.filter((part) => part !== undefined).join(" · ")).filter(Boolean)
    })
    const height = createMemo(() => [row.item.entry.row.title, ...facts()].reduce((lines, text) => lines + wrappedLineCount(text, titleWidth()), result().length))
    const rails = () => Array.from({ length: height() }, (_, line) => row.item.entry.rails.map((rail) => RAILS[rail][line === 0 ? 0 : 1]).join("")).join("\n")
    const mark = () => row.item.words.mark
    return <>
      <Show when={row.item.entry.rails.length > 0}><text selectable={false} flexShrink={0} width={RAIL_WIDTH * row.item.entry.rails.length} fg={theme.textMuted} wrapMode="none">{rails()}</text></Show>
      <box flexDirection="column" flexShrink={0} width={MARK_WIDTH}>
        <text selectable={false} fg={markColor(mark(), theme)}>{MARKS[mark()]}</text>
        <Show when={row.item.entry.opens}><text selectable={false} fg={theme.textMuted}>{Array.from({ length: height() - 1 }, () => "│").join("\n")}</text></Show>
      </box>
      <box flexDirection="column" flexShrink={0} width={titleWidth()}>
        <text selectable={false} fg={result().length > 0 ? theme.textBright : theme.text} attributes={row.selected ? BOLD : undefined} wrapMode="word">{row.item.entry.row.title}</text>
        <Show when={result().length > 0}><text selectable={false} fg={resultColor()} wrapMode="none">{result().join("\n")}</text></Show>
        <For each={facts()}>{(line) => <text selectable={false} fg={theme.textMuted} wrapMode="word">{line}</text>}</For>
      </box>
      <Show when={wide()}><text selectable={false} fg={theme.textMuted} width={stateWidth()} flexShrink={0} wrapMode="word">{row.item.words.state}</text></Show>
    </>
  }

  function Command(row: { readonly item: Extract<BackgroundListRow, { kind: "command" }>; readonly selected: boolean; readonly open: boolean; readonly onStop: () => void }) {
    const mark = () => row.item.mark
    return <>
      <text selectable={false} width={MARK_WIDTH} flexShrink={0} fg={theme.textMuted}>{props.togglesOutput(row.item.row) ? row.open ? "▾" : "▸" : " "}</text>
      <text selectable={false} width={MARK_WIDTH} flexShrink={0} fg={markColor(mark(), theme)}>{MARKS[mark()]}</text>
      <box flexDirection="column" flexGrow={1} flexShrink={1}>
        <text selectable={false} fg={theme.text} attributes={row.selected ? BOLD : undefined} wrapMode="word">{row.item.row.title}</text>
        <text selectable={false} fg={theme.textMuted} wrapMode="word">{row.item.detail}</text>
      </box>
      <Show when={row.item.row.stop !== undefined}><StopControl label={"Stop"} onPress={row.onStop} /></Show>
    </>
  }

  /** The rows of one tab. A tab that the person left stays mounted, so it comes back as it was. */
  function List(list: { readonly tab: BackgroundTab }) {
    const view = createMemo(() => props.view(list.tab))
    const shown = () => props.tab === list.tab
    const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
    useListSelectionReveal({
      viewport,
      revision: () => view().revision,
      layout: () => [view().rows, view().rows.map((row) => props.tail(row.id)), modalWidth(), listMaxHeight()],
      elements: (scroll) => view().rows.flatMap((row) => { const element = scroll.content.findDescendantById(row.id); return element ? [element] : [] }),
      selected: (scroll) => {
        const row = view().rows[view().cursor]
        return row === undefined ? undefined : scroll.content.findDescendantById(`${row.id}:header`)
      },
      heading: (scroll) => {
        const above = view().rows[view().cursor - 1]
        return above?.kind === "heading" ? scroll.content.findDescendantById(above.id) : undefined
      },
    })
    const Item = (at: { readonly item: Accessor<BackgroundListRow>; readonly index: Accessor<number> }) => {
      const selected = () => view().cursor === at.index()
      const tail = createMemo(() => props.tail(at.item().id))
      const agent = () => { const item = at.item(); return item.kind === "agent" ? item : undefined }
      const command = () => { const item = at.item(); return item.kind === "command" ? item : undefined }
      const action = () => { const item = at.item(); return item.kind === "action" ? item : undefined }
      const more = () => { const item = at.item(); return item.kind === "more" ? item : undefined }
      // A blank line follows each command, so the heading below it needs none of its own.
      const spaced = () => list.tab === "commands" && at.item().kind !== "heading"
      const label = () => {
        const item = at.item()
        if (item.kind !== "heading") return undefined
        return item.count === undefined ? item.label : `${item.label} ${item.count}`
      }
      return (
        <box id={at.item().id} flexDirection="column" flexShrink={0} paddingBottom={spaced() ? 1 : 0}>
          <Show when={label()} fallback={
            <box
              id={`${at.item().id}:header`}
              flexDirection="row"
              flexShrink={0}
              paddingRight={1}
              backgroundColor={selected() ? theme.backgroundElement : undefined}
              onMouseDown={() => props.onRowClick(at.index())}
            >
              {/* Text is selectable by default, and OpenTUI starts a selection on press
                  before this row's handler runs; the click then closes the modal and
                  scrolls the transcript under that live selection. */}
              <text selectable={false} width={MARK_WIDTH} flexShrink={0} fg={theme.primary}>{selected() ? ">" : " "}</text>
              <Switch>
                <Match when={action()}>{(item) => (
                  <text selectable={false} fg={theme.text} wrapMode="word" attributes={selected() ? BOLD : undefined}>
                    {item().label}<span style={{ fg: theme.textMuted }}>{item().detail ? `  ${item().detail}` : ""}</span>
                  </text>
                )}</Match>
                <Match when={agent()}>{(item) => <Agent item={item()} selected={selected()} />}</Match>
                <Match when={command()}>{(item) => <Command item={item()} selected={selected()} open={tail() !== undefined} onStop={() => props.onStopClick(at.index())} />}</Match>
                <Match when={more()}>{(item) => <text selectable={false} fg={theme.textMuted} attributes={selected() ? BOLD : undefined}>{`  ${item().label}`}</text>}</Match>
              </Switch>
            </box>
          }>{(text) => <text selectable={false} fg={theme.textMuted} paddingTop={list.tab === "agents" && at.index() > 0 ? 1 : 0}>{text()}</text>}</Show>
          <Show when={tail()}>
            <box flexDirection="column" flexShrink={0} paddingLeft={3 * MARK_WIDTH} paddingRight={1} paddingTop={1}>
              <text fg={theme.textSubtle}>Recent output</text>
              <For each={tail()} fallback={<text fg={theme.textMuted}>No output yet</text>}>
                {(line) => <text fg={theme.textMuted} wrapMode="word">{line || " "}</text>}
              </For>
            </box>
          </Show>
        </box>
      )
    }
    return (
      <box visible={shown()} flexDirection="column">
        <Show when={view().rows.length === 0}><box paddingLeft={MARK_WIDTH}><text fg={theme.textMuted}>{view().empty}</text></box></Show>
        <scrollbox ref={setViewport} visible={view().rows.length > 0} maxHeight={listHeight()} scrollbarOptions={{ visible: false }}>
          <box flexDirection="column" flexShrink={0}>
            <Key each={view().rows} by="id">{(item, index) => <Item item={item} index={index} />}</Key>
          </box>
        </scrollbox>
      </box>
    )
  }
  // A tab builds its rows when it first shows.
  const visited = createMemo<ReadonlySet<BackgroundTab>>((before) => before.has(props.tab) ? before : new Set([...before, props.tab]), new Set<BackgroundTab>())

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.bg} width={modalWidth()} onClose={() => props.onClose()}
      titleContent={<Tabs tab={props.tab} count={(tab) => props.view(tab).count} onTab={props.onTab} />}>
      <box height={1} />
      <For each={BACKGROUND_TABS}>{({ id: tab }) => <Show when={visited().has(tab)}><List tab={tab} /></Show>}</For>
      <Show when={props.cancelQuestion} fallback={<box paddingTop={1}><ModalFooter rows={[footer()]} lines={footerLines()} /></box>}>{(question) => (
        <box flexDirection="column" paddingTop={1} gap={1}>
          <text fg={theme.warning} wrapMode="word">{childCancelConfirmation(question().name, question()).title}</text>
          <ChildCancelQuestion name={question().name} options={question()} onAnswer={(confirmed) => props.onCancelAnswer(confirmed)} />
        </box>
      )}</Show>
    </ModalFrame>
  )
}
