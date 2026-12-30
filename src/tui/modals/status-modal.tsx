/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable, TextRenderable } from "@opentui/core"
import { StyledText, fg as stFg } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { MODAL_FRAME_CHROME_ROWS, ModalFrame } from "@tui/components/modal/modal-frame"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "@tui/components/modal/modal-copy"
import type { FrameReading } from "@tui/components/modal/reading-view"
import { ModalFooter } from "@tui/components/modal/modal-footer"
import { useListSelectionReveal } from "@tui/components/modal/scroll/use-list-selection-reveal"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createSignal } from "solid-js"
import { statusRowKey, type StatusRow } from "./status-modal-types.js"
import { BOLD, HIDDEN } from "../terminal/text-attributes.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"

interface StatusModalProps {
  rows: readonly StatusRow[]
  cursor: number
  /** The reading behind the rows of the modules, which the frame's border speaks for. */
  reading?: FrameReading | undefined
  onClose: () => void
  onRowClick: (rowIndex: number) => void
}

const FRAME_GAP = 1
const rowId = (index: number): string => `status-row:${index}`

export function StatusModal(props: StatusModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.status, {
    // The frame puts one gap above the rows and one below them.
    reservedRows: MODAL_FRAME_CHROME_ROWS + 2 * FRAME_GAP, maxHeight: Number.MAX_SAFE_INTEGER, footerRows: () => MODAL_CONTROL_COPY.status,
  })
  const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
  useListSelectionReveal({
    viewport,
    revision: () => props.cursor,
    layout: () => [props.rows, modalWidth(), listMaxHeight()],
    elements: (scroll) => props.rows.flatMap((_, index) => scroll.content.findDescendantById(rowId(index)) ?? []),
    reveal: (scroll) => {
      if (props.rows[props.cursor] === undefined) return false
      scroll.scrollChildIntoView(rowId(props.cursor))
      return true
    },
  })
  // Module rows bring labels of any length, so the label column follows the longest one with one cell of gap.
  const labelColumn = (): number => Math.max(12, ...props.rows.map((row) => row.label.length + 1))

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.status} width={modalWidth()} reading={props.reading} onClose={() => props.onClose()} gap={FRAME_GAP}>
      <scrollbox ref={setViewport} maxHeight={listMaxHeight()} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: false }}>
        <Key each={props.rows} by={statusRowKey}>
          {(row, index) => (
            <box
              id={rowId(index())}
              flexDirection="row"
              flexShrink={0}
              backgroundColor={props.cursor === index() ? theme.backgroundElement : undefined}
              onMouseDown={() => props.onRowClick(index())}
            >
              <text width={labelColumn()} flexShrink={0} fg={row().waits ? theme.textMuted : row().tone === "warning" ? theme.warning : theme.text} attributes={BOLD}>{row().label}</text>
              <text ref={(el: TextRenderable) => {
                createEffect(() => {
                  const { value, action, hint, waits } = row()
                  el.content = new StyledText([
                    stFg(theme.textMuted)(value),
                    // A row that waits offers no command. The hidden words keep their cells, so the row wraps as before.
                    ...(action?.kind === "command" ? [waits ? { ...stFg(theme.textMuted)(`  /${action.id}`), attributes: HIDDEN } : stFg(theme.primary)(`  /${action.id}`)] : []),
                    // A multi-line hint reads as one paragraph here and line by line in the web sheet.
                    ...(hint === undefined ? [] : [stFg(theme.textMuted)(`  ${hint.replace(/\n/g, " · ")}`)]),
                  ])
                })
              }} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="word" />
            </box>
          )}
        </Key>
      </scrollbox>
      <ModalFooter rows={MODAL_CONTROL_COPY.status} align="left" />
    </ModalFrame>
  )
}