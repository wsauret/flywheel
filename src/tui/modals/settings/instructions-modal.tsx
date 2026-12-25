/** @jsxImportSource @opentui/solid */

import type { BoxRenderable, MouseEvent, ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js"
import { PROMPT_SECTIONS_ALL_ON, PROMPT_SECTIONS_APPLY, PROMPT_SECTIONS_NO_CHAT, promptSectionHead, promptSectionOffHeading, promptSectionReaderHeading, promptSectionState } from "../../../protocol/settings/prompt-section-copy.js"
import { PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionSwitch } from "../../../protocol/settings/prompt-sections.js"
import { settingCatalogRow } from "../../../protocol/settings/setting-catalog.js"
import { Button } from "../../components/controls/button.js"
import { useHoverHighlight } from "../../components/controls/use-hover-highlight.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_FRAME_CHROME_ROWS, MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../../components/modal/modal-frame.js"
import { computeResponsivePaneLayout } from "../../components/modal/modal-layout.js"
import { createModalScrollController, type ModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { useTheme } from "../../context/theme.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { useWrappedLineCount } from "../../terminal/text.js"
import type { InstructionTexts } from "./use-instruction-texts.js"

type Section = (typeof PROMPT_SECTION_SWITCHES)[number]

interface InstructionsModalProps {
  readonly selected: PromptSectionSwitch
  /** The saved list of the sections that are off. */
  readonly disabled: readonly string[]
  /** Whether a change of this section is being saved. */
  readonly saving: (id: PromptSectionSwitch) => boolean
  readonly texts: InstructionTexts
  /** Scrolls the preview, also from the keys of the view. */
  readonly textScroll: ModalScrollController
  readonly onSelect: (id: PromptSectionSwitch) => void
  readonly onToggle: (id: PromptSectionSwitch) => void
  readonly onAllOn: () => void
  readonly onBack: () => void
  readonly onClose: () => void
}

/** The rows outside the panes and the footer: the frame, the line on when a change applies, and two blank rows. */
const RESERVED_ROWS = MODAL_FRAME_CHROME_ROWS + 3
const MAX_PANE_HEIGHT = 64

/** The scrollbar of both panes. It shows only while the content of its pane does not fit. */
const scrollbarStyle = (theme: TuiTheme) => ({ paddingLeft: 1, trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } })

/** The nine switches of the built-in instructions, and beside them the exact text of the highlighted one
 *  (PI-CAP-036). A narrow terminal puts the text under the list. */
export function InstructionsModal(props: InstructionsModalProps): JSX.Element {
  const { theme } = useTheme()
  const wrappedLineCount = useWrappedLineCount()
  const { modalWidth, listMaxHeight, termWidth } = useModalDimensions(MODAL_FRAME_WIDTHS.instructions, { reservedRows: RESERVED_ROWS, maxHeight: MAX_PANE_HEIGHT, footerRows: () => MODAL_CONTROL_COPY.instructions })
  const layout = createMemo(() => {
    const width = Math.max(1, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET)
    const panes = computeResponsivePaneLayout(termWidth(), width, listMaxHeight() - (wrappedLineCount(PROMPT_SECTIONS_APPLY, width) - 1))
    if (panes.mode === "split") return panes
    // A stacked switch takes one line, and the text gets the lines that the list does not need.
    const listHeight = Math.min(panes.listHeight, PROMPT_SECTION_SWITCHES.length)
    return { ...panes, listHeight, previewHeight: panes.previewHeight + panes.listHeight - listHeight }
  })
  const stacked = () => layout().mode === "stacked"
  const list = createModalScrollController()
  onCleanup(list.detach)

  return (
    <ModalFrame title={settingCatalogRow("disabled-prompt-sections").label} width={modalWidth()} onClose={() => props.onClose()}
      back={{ label: "Back", onPress: () => props.onBack() }}
      titleAccessory={<Button label={PROMPT_SECTIONS_ALL_ON} hotkey="a" disabled={promptSectionsOff(props.disabled).length === 0} onPress={() => props.onAllOn()} />}>
      <text fg={theme.textMuted} wrapMode="word">{PROMPT_SECTIONS_APPLY}</text>
      <box height={1} />
      <box flexDirection={stacked() ? "column" : "row"} gap={layout().gap}>
        <scrollbox ref={(element: ScrollBoxRenderable) => list.attach(element)} width={layout().listWidth} height={layout().listHeight} verticalScrollbarOptions={scrollbarStyle(theme)}>
          <For each={PROMPT_SECTION_SWITCHES}>{(section) => (
            <SwitchRow section={section} selected={props.selected === section.id} disabled={props.disabled} saving={props.saving(section.id)} stacked={stacked()}
              scroll={list} onSelect={() => props.onSelect(section.id)} onToggle={() => props.onToggle(section.id)} />
          )}</For>
        </scrollbox>
        <Show when={PROMPT_SECTION_SWITCHES.find(({ id }) => id === props.selected)} keyed>{(section) => (
          <TextPane section={section} disabled={props.disabled} texts={props.texts} width={layout().previewWidth} height={layout().previewHeight} stacked={stacked()} scroll={props.textScroll} />
        )}</Show>
      </box>
      <box height={1} />
      <ModalFooter rows={MODAL_CONTROL_COPY.instructions} />
    </ModalFrame>
  )
}

/** One switch. A press on the row highlights it, and only a press on its checkbox changes it. */
function SwitchRow(props: {
  readonly section: Section
  readonly selected: boolean
  readonly disabled: readonly string[]
  readonly saving: boolean
  readonly stacked: boolean
  readonly scroll: ModalScrollController
  readonly onSelect: () => void
  readonly onToggle: () => void
}): JSX.Element {
  const { theme } = useTheme()
  const [element, setElement] = createSignal<BoxRenderable>()
  const hover = useHoverHighlight()
  const state = () => promptSectionState(props.section.id, props.disabled)
  const color = () => props.selected ? theme.primary : state().on ? theme.text : theme.textMuted
  createEffect(() => {
    const row = element()
    if (row && props.selected) props.scroll.scrollIntoView(row)
  })
  function toggle(event: MouseEvent): void {
    event.stopPropagation()
    props.onSelect()
    props.onToggle()
  }
  return (
    <box ref={setElement} selectable={false} flexDirection="column" flexShrink={0} paddingRight={1}
      backgroundColor={props.selected ? theme.backgroundElement : hover.background()} {...hover.handlers} onMouseDown={() => props.onSelect()}>
      <box flexDirection="row" height={1}>
        <text selectable={false} flexShrink={0} fg={color()}>{props.selected ? "› " : "  "}</text>
        <box flexShrink={0} onMouseDown={toggle}><text selectable={false} fg={state().held === undefined ? color() : theme.textMuted}>{state().on ? "[x] " : "[ ] "}</text></box>
        <text selectable={false} flexShrink={0} fg={color()} attributes={props.selected ? BOLD : undefined}>{props.section.name}</text>
        <box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden" alignItems="flex-end" paddingLeft={2}>
          <text selectable={false} fg={props.saving ? theme.textMuted : theme.warning} wrapMode="none" truncate>{props.saving ? "Saving..." : state().held ?? ""}</text>
        </box>
      </box>
      <Show when={!props.stacked}><text selectable={false} fg={theme.textMuted} wrapMode="word" paddingLeft={6}>{props.section.description}</text></Show>
    </box>
  )
}

/** The exact text of one switch. It starts at its top, because each section mounts its own pane. */
function TextPane(props: {
  readonly section: Section
  readonly disabled: readonly string[]
  readonly texts: InstructionTexts
  readonly width: number
  readonly height: number
  readonly stacked: boolean
  readonly scroll: ModalScrollController
}): JSX.Element {
  const { theme } = useTheme()
  const preview = createMemo(() => props.texts.kind === "ready" ? props.texts.previews.get(props.section.id) : undefined)
  const state = () => promptSectionState(props.section.id, props.disabled)
  onCleanup(() => props.scroll.detach())
  return (
    <box width={props.width} height={props.height} flexDirection="column" border={props.stacked ? ["top"] : ["top", "bottom", "left", "right"]} borderStyle="rounded"
      borderColor={theme.borderSubtle} paddingLeft={props.stacked ? 0 : 1} paddingRight={props.stacked ? 0 : 1}>
      <box flexDirection="row" flexWrap="wrap" columnGap={2} flexShrink={0}>
        <text fg={theme.primary} attributes={BOLD} wrapMode="none">{props.section.name}</text>
        <text fg={state().on ? theme.textMuted : theme.warning} wrapMode="word">{promptSectionHead(state(), preview())}</text>
      </box>
      <Show when={props.stacked}><text fg={theme.textMuted} flexShrink={0} wrapMode="word">{props.section.description}</text></Show>
      <scrollbox
        ref={(element: ScrollBoxRenderable) => props.scroll.attach(element)}
        flexGrow={1} flexShrink={1} minHeight={1} marginTop={props.stacked ? 0 : 1}
        viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={scrollbarStyle(theme)}
      >
        <Show when={preview()} fallback={<Message texts={props.texts} />}>
          {(shown) => <>
            <For each={shown().texts}>{({ reader, passages }, index) => (
              <box flexDirection="column" gap={1} paddingTop={index() === 0 ? 0 : 1}>
                <Show when={promptSectionReaderHeading(reader)}>{(heading) => <text fg={theme.secondary} attributes={BOLD} wrapMode="word">{heading()}</text>}</Show>
                <For each={passages}>{(passage) => <>
                  <Show when={passage.on}><text fg={theme.text} wrapMode="word">{passage.on}</text></Show>
                  <Show when={passage.off}>
                    {/* The indent and the color end where the next passage of the prompt starts. */}
                    <box flexDirection="column" paddingLeft={2}>
                      <text fg={theme.secondary} wrapMode="word">{promptSectionOffHeading(passage)}</text>
                      <text fg={theme.textMuted} wrapMode="word">{passage.off}</text>
                    </box>
                  </Show>
                </>}</For>
              </box>
            )}</For>
            <Show when={shown().reason}><text fg={theme.textMuted} wrapMode="word">{shown().reason}</text></Show>
          </>}
        </Show>
      </scrollbox>
    </box>
  )
}

/** What the pane says while it holds no text. */
function Message(props: { readonly texts: InstructionTexts }): JSX.Element {
  const { theme } = useTheme()
  return (
    <Switch fallback={<text fg={theme.textMuted}>Loading...</text>}>
      <Match when={props.texts.kind === "no-chat"}><text fg={theme.textMuted} wrapMode="word">{PROMPT_SECTIONS_NO_CHAT}</text></Match>
      <Match when={props.texts.kind === "failed" && props.texts}>{(failed) => <text fg={theme.error} wrapMode="word">{`Could not read the text: ${failed().message}`}</text>}</Match>
    </Switch>
  )
}