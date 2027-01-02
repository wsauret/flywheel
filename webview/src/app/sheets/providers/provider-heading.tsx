import { Show } from "solid-js"
import type { authStatusReading } from "../../../../../src/protocol/client/auth/auth-status-state.js"

/** The name row of a provider or an account: its name, what tells it apart on a second line, and its state at the right.
 *  A row with `disclosure` opens the controls below it. A name above several accounts has neither a state nor controls. */
export function ProviderHeading(props: {
  readonly label: string
  readonly note?: string | undefined
  readonly reading?: { readonly status: string; readonly tone: ReturnType<typeof authStatusReading>["tone"] }
  readonly disclosure?: { readonly expanded: boolean; readonly onToggle: () => void } | undefined
}) {
  const body = <>
    <span class="sheet-row-main">
      <span class="sheet-row-label">{props.label}</span>
      <Show when={props.note}><span class="sheet-row-detail">{props.note}</span></Show>
    </span>
    <Show when={props.reading}>{reading => <span class="sheet-row-value" data-tone={reading().tone}>{reading().status}</span>}</Show>
  </>
  return <Show when={props.disclosure !== undefined} fallback={<div class="sheet-row provider-row">{body}</div>}>
    <button class="sheet-row sheet-row-button provider-row" type="button" aria-expanded={props.disclosure?.expanded} onClick={() => props.disclosure?.onToggle()}>{body}</button>
  </Show>
}
