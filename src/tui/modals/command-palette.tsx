/** @jsxImportSource @opentui/solid */

import { createMemo } from "solid-js"
import { commandColumns } from "../commands/command-catalog.js"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "@tui/components/modal/modal-frame"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "@tui/components/modal/modal-copy"

import type { CommandPaletteState } from "./command-palette-types.js"
import { ModalSelect } from "../components/modal/select/modal-select.js"
import { ControlledTextField } from "../components/controls/controlled-text-field.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"

interface CommandPaletteProps {
  state: CommandPaletteState
  onClose: () => void
  onRowClick: (rowIndex: number) => void
}


export function CommandPalette(props: CommandPaletteProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.commands, { footerRows: () => [MODAL_CONTROL_COPY.commands[0]] })

  const result = createMemo(() => {
    const { rows, ...counts } = props.state.result
    const tokenWidth = Math.max(...rows.map(row => row.kind === "option" ? row.option.value.length : 0))
    // The select row has two cells of padding, two for its marker and two for selection.
    const width = modalWidth() - MODAL_FRAME_HORIZONTAL_INSET - 6
    return { ...counts, rows: rows.map(row => {
      if (row.kind !== "option") return row
      const { token, detail } = commandColumns(row.option, tokenWidth, width)
      return { ...row, option: { id: row.id, value: row.option.value, title: token, rightDetail: ` ${detail}` } }
    }) }
  })

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.help} width={modalWidth()} onClose={() => props.onClose()}>
      <box paddingTop={1} paddingLeft={2}>
        <ControlledTextField presentation={props.state.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="Filter commands" width={Math.max(1, modalWidth() - 8)} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <box height={1} />
      <ModalSelect
        result={result()}
        cursor={props.state.cursor}
        navigationRevision={props.state.navigationRevision}
        theme={theme}
        listMaxHeight={listMaxHeight()}
        onRowClick={props.onRowClick}
        footerRows={[MODAL_CONTROL_COPY.commands[0]]}
        emptyFooterRows={[MODAL_CONTROL_COPY.commands[1]]}
      />
    </ModalFrame>
  )
}
