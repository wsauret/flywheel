import { Index } from "solid-js"

import type { TotalValueCopy } from "../../../../../src/protocol/client/session/header/session-readings.js"

/** Shows the amounts that the total value reading adds (PI-INTERACTION-129). */
export function TotalValueBreakdown(props: { readonly copy: TotalValueCopy }) {
  return (
    <div class="toolbar-popover" role="dialog" aria-label={props.copy.title}>
      <dl class="toolbar-popover-amounts">
        <Index each={props.copy.amounts}>{(row) => <><dt>{row().label}</dt><dd>{row().amount}</dd></>}</Index>
      </dl>
      <Index each={props.copy.notes}>{(note) => <span class="toolbar-popover-detail">{note()}</span>}</Index>
    </div>
  )
}
