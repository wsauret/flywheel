/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeymap } from "@tui/context/keymap"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { BOLD } from "@tui/terminal/text-attributes"
import { createEffect, createMemo, For, Index, on, onCleanup } from "solid-js"
import { MODAL_FRAME_CHROME_ROWS, ModalFrame } from "../modal-frame.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../modal-copy.js"
import { ModalFooter } from "../modal-footer.js"
import type { ModalScrollController } from "../scroll/modal-scroll-controller.js"
import { HELP_SHORTCUT_SECTIONS, helpShortcuts } from "./modal-help-shortcuts.js"
import { KERNEL_COMMAND_NAMES } from "../../../../protocol/commands/command-names.js"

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
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.help, { reservedRows: MODAL_FRAME_CHROME_ROWS + 2, maxHeight: 24, footerRows: () => MODAL_CONTROL_COPY.help })
  let list: ScrollBoxRenderable | undefined
  // A remapped tab range can wrap above the reader.
  createEffect(on(shortcuts, () => {
    const top = list && props.scroll.firstVisible(list.getChildren().flatMap(section => section.getChildren()))
    if (top) props.scroll.preserveAnchor(top)
  }, { defer: true }))

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.shortcuts} width={modalWidth()} onClose={() => props.onClose()} gap={1}>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          list = el
          props.scroll.attach(el)
          onCleanup(() => props.scroll.detach())
        }}
        maxHeight={listMaxHeight()}
        viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={{ paddingLeft: 1, trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
      >
        <For each={HELP_SHORTCUT_SECTIONS}>
          {(section, sectionIndex) => (
            <box flexDirection="column" paddingTop={sectionIndex() === 0 ? 0 : 1}>
              <text fg={theme.primary} attributes={BOLD}>{section}</text>
              <Index each={shortcuts().filter((shortcut) => shortcut[2] === section)}>
                {(shortcut) => (
                  <box flexDirection="row" gap={2}>
                    <text fg={theme.text} attributes={BOLD} flexShrink={0} width="48%" wrapMode="word">{shortcut()[0]}</text>
                    <text fg={theme.text} flexShrink={1} wrapMode="word">{shortcut()[1]}</text>
                  </box>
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
