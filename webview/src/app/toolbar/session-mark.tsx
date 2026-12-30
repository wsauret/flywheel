import { ROW_MARK_GLYPHS, ROW_MARK_LABELS, type RowMark } from "../../../../src/protocol/client/session/row-marks.js"

/** The mark of a list row and of the open chat. The chat header reserves its
 *  space even with no mark; a list row reserves none (PI-INTERACTION-301). */
export function SessionMark(props: { readonly mark: RowMark | undefined }) {
  const glyph = () => props.mark === undefined || props.mark === "working" ? "" : ROW_MARK_GLYPHS[props.mark]
  return <span class="session-mark" data-mark={props.mark} role="img" aria-label={props.mark && ROW_MARK_LABELS[props.mark]} aria-hidden={props.mark === undefined || undefined}>{glyph()}</span>
}
