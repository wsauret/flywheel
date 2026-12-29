import { Show } from "solid-js"
import { useClient } from "../../app/client-context.js"
import { InstallGuide } from "./install-guide.js"
import { createPushRegistration } from "./push-registration.js"
import "./install-guide.css"

export function PushGuide(props: { readonly visible: boolean }) {
  const client = useClient()
  if (!client.host.capabilities.remote) return null
  const registration = createPushRegistration(client)
  const message = () => {
    const state = registration.state()
    switch (state.kind) {
      case "permission": return "Get notified when a session needs you."
      case "denied": return client.host.capabilities.push?.settingsInstructions ?? "Allow notifications in browser settings."
      case "move": return `Notifications come from ${state.machine ?? "another machine"}.`
      case "unavailable": return "For notifications, use a browser that supports them."
      case "failed": return state.message ?? "Could not turn on notifications."
    }
  }
  return <Show when={props.visible && !registration.dismissed()}>
    <Show when={registration.state().kind === "install" && registration.snapshot()?.install}>
      {guide => <div class="push-guide"><InstallGuide guide={guide()} onPrompt={client.host.capabilities.remote?.promptInstall} onDismiss={registration.dismiss} forceVisible /></div>}
    </Show>
    <Show when={message()}>{text => (
      <section class="action-notice push-notice" aria-label="Notifications">
        <span title={text()}>{text()}</span>
        <button class="ghost-text" onClick={registration.dismiss}>Later</button>
        <Show when={registration.state().kind !== "denied" && registration.state().kind !== "unavailable"}>
          <button class="notice-action" aria-disabled={registration.busy() || undefined} aria-busy={registration.busy() || undefined} onClick={() => { if (!registration.busy()) void registration.enable() }}>
            {registration.state().kind === "move" ? "Move here" : registration.state().kind === "failed" ? "Try again" : "Turn on"}
          </button>
        </Show>
      </section>
    )}</Show>
  </Show>
}
