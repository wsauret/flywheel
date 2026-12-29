import { createMemo, Show } from "solid-js"

import { providerSetup } from "../../../../../src/protocol/client/providers/provider-setup.js"
import { providerSetupAction } from "../../../../../src/protocol/client/providers/provider-summary.js"
import { shownOf, standsIn } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { activeModelOf } from "../../../client/session/residents/active-model.js"
import { useClient } from "../../client-context.js"
import { Icon, ICONS } from "../../controls/icons.js"

/** The seat in use, always in view the way the terminal's prompt frame shows
 *  it: the running agent's model during a workflow, the chat's otherwise.
 *  When no provider can serve, the same button opens Authentication. While the
 *  page moves to another chat, the last chat's label stays and a press waits. */
export function ModelButton(props: { readonly focusKey: string }) {
  const client = useClient()
  const setup = createMemo(() => {
    const auth = shownOf(client.state().authStatus)?.auth
    return auth !== undefined && providerSetup(auth) === "none" ? providerSetupAction(auth) : undefined
  })
  const seat = () => client.state().seat
  const model = createMemo(() => setup() ? undefined : activeModelOf(shownOf(seat())))
  const waits = () => standsIn(client.state().authStatus) || (setup() === undefined && standsIn(seat()))
  /** The seat could not be read, so there is no model to name. The sheet says why and offers Retry. */
  const failed = () => setup() === undefined && seat().kind === "failed"
  const effortWords = (lead: string) => model()?.effort === undefined ? "" : `${lead} ${model()?.effort} effort`
  const speed = () => model()?.runsFast ? ", fast" : ""
  const plain = () => setup() ?? (failed() ? "Model unavailable" : undefined)
  return (
    <button data-input-focus={props.focusKey} class="composer-model" data-setup={setup() !== undefined ? "" : undefined}
      disabled={!plain() && !model()} aria-disabled={waits() || undefined} aria-busy={waits() || undefined}
      title={plain() ?? (model() && `${model()?.model}${effortWords(" at")}${speed()}. Change the model.`)}
      aria-haspopup="dialog" aria-label={plain() ?? (model() && `Model: ${model()?.model}${effortWords(",")}${speed()}`)}
      onClick={() => { if (!waits()) client.openSheet(setup() ? "providers" : "model") }}>
      <span class="composer-model-name">{plain() ?? model()?.model}</span>
      <Show when={model()?.effort}>{(effort) => <span class="composer-model-effort">{effort()}</span>}</Show>
      <Show when={model()?.runsFast}><span class="composer-model-fast">fast</span></Show>
      <Show when={model()}><Icon path={ICONS.chevronDown} size={12} /></Show>
    </button>
  )
}
