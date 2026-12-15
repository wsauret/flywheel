import { createMemo, Show, type JSX } from "solid-js"

/** Cold stages fill the pane without disposing an existing conversation. */
export function PersistentPane(props: {
  readonly active: boolean
  readonly children: JSX.Element
  readonly takeover: JSX.Element
}) {
  const mounted = createMemo((wasMounted) => wasMounted || props.active, false)
  return (
    <>
      <Show when={mounted()}>
        <div class="pane-resident" inert={!props.active}>
          {props.children}
        </div>
      </Show>
      <Show when={!props.active}>
        <div class="pane-takeover">{props.takeover}</div>
      </Show>
    </>
  )
}
