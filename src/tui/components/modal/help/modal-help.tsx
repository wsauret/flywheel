/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import { StyledText, bold as stBold, fg as stFg } from "@opentui/core"
import { useKeymap } from "@tui/context/keymap"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { BOLD } from "@tui/terminal/text-attributes"
import { useWrappedLineCount } from "@tui/terminal/text"
import { createEffect, createMemo, For, Index, onCleanup } from "solid-js"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../modal-frame.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../modal-copy.js"
import { ModalFooter } from "../modal-footer.js"
import type { ModalScrollController } from "../scroll/modal-scroll-controller.js"
import { HELP_SHORTCUT_SECTIONS, helpShortcuts } from "./modal-help-shortcuts.js"
import { KERNEL_COMMAND_NAMES } from "../../../../protocol/commands/command-names.js"

const HELP_SUBTITLE = "Prompt editing and application controls"

interface ModalHelpProps {
  onClose: () => void
  scroll: ModalScrollController
}

export function ModalHelp(props: ModalHelpProps) {
  const { theme } = useTheme()
  const { keymap } = useKeymap()
  // A [keybindings] change rebuilds the keymap; the open sheet then shows
  // the new chords in its mounted rows, at the same scroll position.
  const shortcuts = createMemo(() => helpShortcuts(keymap.chordFor))
  // Frame chrome (5), the subtitle line, and the gaps around the list (3).
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.help, { maxHeight: 24, footerRows: () => MODAL_CONTROL_COPY.help })
  const wrappedLineCount = useWrappedLineCount()
  // A narrow frame wraps the subtitle, and the list gives up each line past the first.
  const listHeight = () => Math.max(1, listMaxHeight() - (wrappedLineCount(HELP_SUBTITLE, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET) - 1))

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.shortcuts} width={modalWidth()} onClose={() => props.onClose()} gap={1}>
      <text fg={theme.textMuted}>{HELP_SUBTITLE}</text>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          props.scroll.attach(el)
          onCleanup(() => props.scroll.detach())
        }}
        maxHeight={listHeight()}
        viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={{ paddingLeft: 1, trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
      >
        <For each={HELP_SHORTCUT_SECTIONS}>
          {(section, sectionIndex) => (
            <box flexDirection="column" paddingTop={sectionIndex() === 0 ? 0 : 1}>
              <text fg={theme.primary} attributes={BOLD}>{section}</text>
              <Index each={shortcuts().filter((shortcut) => shortcut[2] === section)}>
                {(shortcut) => (
                  <text ref={(el: TextRenderable) => {
                    createEffect(() => {
                      const [key, label] = shortcut()
                      el.content = new StyledText([
                        stBold(stFg(theme.text)(key.padEnd(28))),
                        stFg(theme.textMuted)(" - "),
                        stFg(theme.text)(label),
                      ])
                    })
                  }} />
                )}
              </Index>
            </box>
          )}
        </For>
      </scrollbox>
      <ModalFooter rows={MODAL_CONTROL_COPY.help} align="left" />
    </ModalFrame>
  )
}
