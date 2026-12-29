import { ROW_MARK_GLYPHS, ROW_MARK_LABELS, type RowMark } from "../../../../src/protocol/client/session/row-marks.js"

/** Rows and the open chat reserve the same space even with no mark. */
export function SessionMark(props: { readonly mark: RowMark | undefined }) {
  const glyph = () => props.mark === undefined || props.mark === "working" ? "" : ROW_MARK_GLYPHS[props.mark]
  return <span class="session-mark" data-mark={props.mark} role="img" aria-label={props.mark && ROW_MARK_LABELS[props.mark]} aria-hidden={props.mark === undefined || undefined}>{glyph()}</span>
}
