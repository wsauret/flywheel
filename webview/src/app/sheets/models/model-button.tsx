import { createMemo, Show } from "solid-js"

import { providerSetupAction } from "../../../../../src/protocol/client/providers/provider-summary.js"
import type { ActiveModel } from "../../../client/session/residents/active-model.js"
import { useClient } from "../../client-context.js"
import { Icon, ICONS } from "../../controls/icons.js"

/** The seat in use, always in view the way the terminal's prompt frame shows
 *  it: the running agent's model during a workflow, the chat's otherwise.
 *  When no provider can serve, the same button opens Authentication. */
export function ModelButton(props: { readonly model: ActiveModel | undefined; readonly focusKey: string }) {
  const client = useClient()
  const setupAuth = createMemo(() => {
    const state = client.state()
    return state.stage === "needs_provider" ? state.authStatus?.auth : null
  })
  const setup = createMemo(() => {
    const auth = setupAuth()
    return auth === null ? undefined : providerSetupAction(auth)
  })
  const model = () => setup() ? undefined : props.model
  const effortWords = (lead: string) => model()?.effort === undefined ? "" : `${lead} ${model()?.effort} effort`
  const speed = () => model()?.runsFast ? ", fast" : ""
  return (
    <button data-input-focus={props.focusKey} class="composer-model" data-setup={setup() !== undefined ? "" : undefined}
      disabled={!setup() && !model()}
      title={setup() ?? (model() && `${model()?.model}${effortWords(" at")}${speed()}. Change the model.`)}
      aria-haspopup="dialog" aria-label={setup() ?? (model() && `Model: ${model()?.model}${effortWords(",")}${speed()}`)}
      onClick={() => client.openSheet(setup() ? "providers" : "model")}>
      <span class="composer-model-name">{setup() ?? model()?.model}</span>
      <Show when={model()?.effort}>{(effort) => <span class="composer-model-effort">{effort()}</span>}</Show>
      <Show when={model()?.runsFast}><span class="composer-model-fast">fast</span></Show>
      <Show when={model()}><Icon path={ICONS.chevronDown} size={12} /></Show>
    </button>
  )
}
