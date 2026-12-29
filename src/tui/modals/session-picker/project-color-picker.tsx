/** @jsxImportSource @opentui/solid */

import { createMemo, createRoot } from "solid-js"
import { PROJECT_COLORS } from "../../../protocol/settings/project-colors.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { createListModalKeys } from "../../components/modal/select/modal-list-keys.js"
import { flattenWithCategories } from "../../components/modal/select/modal-select-helpers.js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import type { ModalContext } from "../../components/modal-stack.js"
import { useTheme } from "../../context/theme.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { projectColor } from "../../context/theme/project-color.js"

/** Opens over the drawer. Only a click or Enter commits a preset. */
export function chooseProjectColor(modal: ModalContext, label: string, current: () => number | undefined, save: (slot: number) => void): void {
  const { selection, dispose } = createRoot((release) => ({ selection: createKeyedListSelection(() => PROJECT_COLORS), dispose: release }))
  selection.select(current() ?? 0)
  const close = () => { entry.close() }
  const select = (slot: number) => {
    if (entry.close() && slot !== current()) save(slot)
  }
  const onKey = createListModalKeys({ rows: () => PROJECT_COLORS, selectable: () => true, cursor: selection.cursor, setCursor: selection.select, onSelect: select, onClose: close })
  const entry = modal.push(() => {
    const { theme } = useTheme()
    const footer = [MODAL_CONTROL_COPY.settings.select]
    const { modalWidth, listMaxHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.theme, { footerRows: () => footer })
    const selected = createMemo(current)
    const options = createMemo(() => flattenWithCategories(PROJECT_COLORS.map((title, value) => ({
      id: title, title, value, statusIcon: "■", statusColor: projectColor(theme, value),
      rightDetail: selected() === value ? "(current)" : "",
    })), false))
    return (
      <ModalFrame title={`Project color · ${label}`} width={modalWidth()} onClose={close}>
        <box height={1} />
        <ModalSelect result={options()} cursor={selection.cursor()} theme={theme} listMaxHeight={listMaxHeight()} onRowClick={select} footerRows={footer} />
      </ModalFrame>
    )
  }, { onKey, onClose: dispose })
}
