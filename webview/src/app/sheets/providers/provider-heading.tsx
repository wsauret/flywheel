import { Show } from "solid-js"
import type { authStatusReading } from "../../../../../src/protocol/client/auth/auth-status-state.js"

/** A subscription group identifies its accounts below. An individual account or key opens its own controls. */
export function ProviderHeading(props: {
  readonly label: string
  readonly reading: { readonly status: string; readonly tone: ReturnType<typeof authStatusReading>["tone"] }
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly kind: "account" | "group" | "provider"
}) {
  return <Show when={props.kind === "account"} fallback={
    <div class="provider-card-title">
      <span class="provider-card-name">{props.label}</span>
      <Show when={props.kind === "provider"}><span class="provider-card-status" data-tone={props.reading.tone}>{props.reading.status}</span></Show>
    </div>
  }>
    <button class="account-card-head" type="button" aria-expanded={props.expanded} onClick={props.onToggle}>
      <span class="account-card-label">{props.label}</span>
      <span class="account-card-status" data-tone={props.reading.tone}>{props.reading.status}</span>
    </button>
  </Show>
}
