import { useTerminalDimensions } from "@opentui/solid"
import { type Accessor, createMemo } from "solid-js"
import { wrapHintRows } from "../../terminal/hint-lines.js"
import { MODAL_FRAME_HORIZONTAL_INSET } from "./modal-frame.js"
import { computeModalListHeight, computeModalWidth } from "./modal-layout.js"

interface ModalDimensions {
  modalWidth: Accessor<number>
  listMaxHeight: Accessor<number>
  /** The lines that the footer takes at the modal's content width: the most
   *  that its rows or any of its variants take. */
  footerLines: Accessor<number>
  termWidth: Accessor<number>
  termHeight: Accessor<number>
}

interface ModalHeightLayout {
  /** The modal's rows outside its list and its footer. */
  readonly reservedRows?: number
  readonly maxHeight?: number
  /** The rows of the modal's ModalFooter. The lines they take at the modal's
   *  content width, wrapped included, come off the list, so the frame stays
   *  on screen (PI-INTERACTION-192). */
  readonly footerRows?: Accessor<readonly string[]>
  /** Every row set that a footer whose rows follow the cursor can show. The
   *  list reserves the most lines that any of them takes, so moving the
   *  cursor never moves the list (PI-INTERACTION-062). */
  readonly footerVariants?: Accessor<readonly (readonly string[])[]>
}

/** The width of a modal at most `maxWidth` columns wide and the height of its list. */
export function useModalDimensions(maxWidth: number, { reservedRows = 9, maxHeight = 18, footerRows = () => [], footerVariants = () => [] }: ModalHeightLayout = {}): ModalDimensions {
  const dimensions = useTerminalDimensions()
  const termWidth = createMemo(() => dimensions()?.width ?? 80)
  const termHeight = createMemo(() => dimensions()?.height ?? 24)
  const modalWidth = createMemo(() => computeModalWidth(termWidth(), maxWidth))
  const footerLines = createMemo(() => Math.max(...[footerRows(), ...footerVariants()].map((rows) => wrapHintRows(rows, modalWidth() - MODAL_FRAME_HORIZONTAL_INSET).length)))
  const listMaxHeight = createMemo(() => computeModalListHeight(termHeight(), reservedRows + footerLines(), maxHeight))
  return { modalWidth, listMaxHeight, footerLines, termWidth, termHeight }
}
