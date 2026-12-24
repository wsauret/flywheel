import { Show } from "solid-js"

import type { ActiveModel } from "../../../client/session/residents/active-model.js"
import { useClient } from "../../client-context.js"
import { Icon, ICONS } from "../../controls/icons.js"

/** The seat in use, always in view the way the terminal's prompt frame shows
 *  it: the running agent's model during a workflow, the chat's otherwise.
 *  Tapping it opens the model sheet. */
export function ModelButton(props: { readonly model: ActiveModel | undefined; readonly focusKey: string }) {
  const client = useClient()
  return (
    <Show when={props.model}>
      {(model) => {
        const effortWords = (lead: string) => model().effort === undefined ? "" : `${lead} ${model().effort} effort`
        const speed = () => model().runsFast ? ", fast" : ""
        return (
          <button data-input-focus={props.focusKey} class="composer-model" title={`${model().model}${effortWords(" at")}${speed()}. Change the model.`} aria-haspopup="dialog" aria-label={`Model: ${model().model}${effortWords(",")}${speed()}`} onClick={() => client.openSheet("model")}>
            <span class="composer-model-name">{model().model}</span>
            <Show when={model().effort}>{(effort) => <span class="composer-model-effort">{effort()}</span>}</Show>
            <Show when={model().runsFast}><span class="composer-model-fast">fast</span></Show>
            <Icon path={ICONS.chevronDown} size={12} />
          </button>
        )
      }}
    </Show>
  )
}
