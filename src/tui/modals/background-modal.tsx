/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { useListSelectionReveal } from "../components/modal/scroll/use-list-selection-reveal.js"
import { backgroundStopWord, canStopBackgroundRow, type BackgroundIndexEntry, type BackgroundIndexFilter } from "../../protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../protocol/session/background-index-protocol-types.js"
import type { FilteredResult } from "../components/modal/select/modal-select-types.js"
import { Button } from "../components/controls/button.js"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../components/modal/modal-frame.js"
import { displayWidth, useWrappedLineCount } from "../terminal/text.js"
import { backgroundFooter, MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../components/modal/modal-copy.js"
import { ModalFooter } from "../components/modal/modal-footer.js"
import { useHoverHighlight } from "../components/controls/use-hover-highlight.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"
import { childCancelConfirmation, type ChildCancelOptions } from "../../protocol/client/work/session-controls.js"
import { ChildCancelQuestion } from "./child-cancel-confirmation.js"
import { BOLD } from "../terminal/text-attributes.js"

interface BackgroundModalProps {
  result: FilteredResult<BackgroundIndexEntry>
  cursor: number
  navigationRevision: number
  hasWork: boolean
  filter: BackgroundIndexFilter
  /** What the list says when it shows no row. */
  empty: string
  tail: (rowId: string) => readonly string[] | undefined
  /** Whether Space shows or hides the output of `row`. */
  togglesOutput: (row: BackgroundWorkRow) => boolean
  onClose: () => void
  onRowClick: (rowIndex: number) => void
  onStopClick: (rowIndex: number) => void
  onFilter: (filter: BackgroundIndexFilter) => void
  /** The child whose Cancel the list asks about, by name. The question
   *  takes the place of the footer, so the list stays as it was. */
  cancelQuestion?: (ChildCancelOptions & { readonly name: string }) | undefined
  onCancelAnswer: (confirmed: boolean) => void
}

function ProcessStopControl(props: { label: "Stop" | "Cancel"; onPress: () => void }) {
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

/** The Active, Agents, or All choice: the shown one reads as the primary control. */
function FilterToggle(props: { filter: BackgroundIndexFilter; onFilter: (filter: BackgroundIndexFilter) => void }) {
  return (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <Button label="Active" muted={props.filter !== "active"} onPress={() => props.onFilter("active")} />
      <Button label="Agents" hotkey="g" muted={props.filter !== "agents"} onPress={() => props.onFilter("agents")} />
      <Button label="All" hotkey="a" muted={props.filter !== "all"} onPress={() => props.onFilter("all")} />
    </box>
  )
}

export function BackgroundModal(props: BackgroundModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight, footerLines } = useModalDimensions(MODAL_FRAME_WIDTHS.background, { footerRows: () => [MODAL_CONTROL_COPY.background[0]] })
  const footer = createMemo(() => {
    const selected = props.result.rows[props.cursor]
    const row = selected?.kind === "option" ? selected.option.value.row : undefined
    return backgroundFooter(row !== undefined, row !== undefined && props.togglesOutput(row), row && canStopBackgroundRow(row) ? backgroundStopWord(row) : undefined)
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
    const width = modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
    const buttons = displayWidth(` ${copy.confirmLabel} y   ${copy.keepLabel} esc `) > width ? 2 : 1
    const questionLines = wrappedLineCount(copy.title, width) + wrappedLineCount(copy.detail, width) + 2 + buttons
    return Math.max(1, listMaxHeight() - (questionLines - footerLines()))
  }
  const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
  useListSelectionReveal({
    viewport,
    revision: () => props.navigationRevision,
    layout: () => [props.result, props.result.rows.map((row) => row.kind === "option" ? props.tail(row.option.id) : undefined), modalWidth(), listMaxHeight()],
    elements: (scroll) => props.result.rows.flatMap((row) => { const element = scroll.content.findDescendantById(row.id); return element ? [element] : [] }),
    reveal: (scroll) => {
      const row = props.result.rows[props.cursor]
      if (row?.kind !== "option") return false
      scroll.scrollChildIntoView(`${row.option.id}:header`)
      return true
    },
  })

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.bg} width={modalWidth()} onClose={() => props.onClose()}>
      <box height={1} />
      <Show when={props.hasWork}>
        <FilterToggle filter={props.filter} onFilter={props.onFilter} />
        <box height={1} />
      </Show>
      <Show
        when={props.result.rows.length > 0}
        fallback={
          <box flexDirection="column">
            <box paddingLeft={2}>
              <text fg={theme.textMuted}>{props.empty}</text>
            </box>
            <Show when={props.cancelQuestion === undefined}>
              <box paddingTop={1}>
                <ModalFooter rows={[props.hasWork ? MODAL_CONTROL_COPY.background[1] : "esc close"]} />
              </box>
            </Show>
          </box>
        }
      >
        <scrollbox
          ref={setViewport}
          maxHeight={listHeight()}
          scrollbarOptions={{ visible: false }}
        >
          <box flexDirection="column" flexShrink={0}>
            <Key each={props.result.rows.filter((row) => row.kind === "option")} by="id">
              {(row) => {
                const entry = () => row().option.value
                const tail = createMemo(() => props.tail(row().option.id))
                const selected = () => props.cursor === row().rowIndex
                return (
                  <box
                    id={row().option.id}
                    flexDirection="column"
                    flexShrink={0}
                    paddingBottom={1}
                  >
                    <box
                      id={`${row().option.id}:header`}
                      flexDirection="row"
                      flexShrink={0}
                      paddingLeft={2 * entry().depth}
                      paddingRight={1}
                      backgroundColor={selected() ? theme.backgroundElement : undefined}
                      onMouseDown={() => props.onRowClick(row().rowIndex)}
                    >
                      {/* Text is selectable by default, and OpenTUI starts a selection on press
                          before this row's handler runs; the click then closes the modal and
                          scrolls the transcript under that live selection. */}
                      <text selectable={false} width={2} flexShrink={0} fg={theme.primary}>{selected() ? ">" : " "}</text>
                      <text selectable={false} width={2} flexShrink={0} fg={theme.textMuted}>{props.togglesOutput(entry().row) ? tail() === undefined ? "▸" : "▾" : " "}</text>
                      <box flexDirection="column" flexGrow={1} flexShrink={1}>
                        <text selectable={false} fg={entry().dimmed ? theme.textMuted : theme.text} attributes={selected() ? BOLD : undefined} wrapMode="word">{row().option.title}</text>
                        {/* The status line is muted in every row; the title alone carries the
                            dimming. No text slot is dimmer than `textMuted` in every theme:
                            `textSubtle` defaults to the midpoint of `text` and `textMuted`. */}
                        <Show when={row().option.rightDetail}>
                          <text selectable={false} fg={theme.textMuted} wrapMode="word">{row().option.rightDetail}</text>
                        </Show>
                      </box>
                      <Show when={canStopBackgroundRow(entry().row)}>
                        <ProcessStopControl label={backgroundStopWord(entry().row)} onPress={() => props.onStopClick(row().rowIndex)} />
                      </Show>
                    </box>
                    <Show when={tail()}>
                      <box flexDirection="column" flexShrink={0} paddingLeft={4 + 2 * entry().depth} paddingRight={1} paddingTop={1}>
                        <text fg={theme.textSubtle}>Recent output</text>
                        <For each={tail()} fallback={<text fg={theme.textMuted}>No output yet</text>}>
                          {(line) => <text fg={theme.textMuted} wrapMode="word">{line || " "}</text>}
                        </For>
                      </box>
                    </Show>
                  </box>
                )
              }}
            </Key>
          </box>
        </scrollbox>
        <Show when={props.cancelQuestion === undefined}>
          <box paddingTop={1}>
            <ModalFooter rows={[footer()]} lines={footerLines()} />
          </box>
        </Show>
      </Show>
      <Show when={props.cancelQuestion}>{(question) => (
        <box flexDirection="column" paddingTop={1} gap={1}>
          <text fg={theme.warning} wrapMode="word">{childCancelConfirmation(question().name, question()).title}</text>
          <ChildCancelQuestion name={question().name} options={question()} onAnswer={(confirmed) => props.onCancelAnswer(confirmed)} />
        </box>
      )}</Show>
    </ModalFrame>
  )
}
