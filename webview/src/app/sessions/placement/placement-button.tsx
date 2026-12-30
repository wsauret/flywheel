import { Show } from "solid-js"
import { useClient } from "../../client-context.js"
import { Icon, ICONS } from "../../controls/icons.js"

/** The project and machine a relay host is attached to, as one button that
 *  leads to the machines and their projects. The phone's session list and
 *  the wide rail both head with it, so the way to another project is the same
 *  on every width (PI-REMOTE-035). */
export function PlacementButton(props: { title?: string | undefined; subtitle?: string | undefined }) {
  const client = useClient()
  const placement = () => client.stack?.placement()
  const subtitle = () => props.subtitle ?? placement()?.machine ?? "No machine selected"
  const Heading = (heading: { chevron?: boolean }) => <span class="toolbar-heading">
    <span class="toolbar-title"><span class="toolbar-title-text">{props.title ?? placement()?.project ?? "Flywheel"}</span><Show when={heading.chevron}><Icon path={ICONS.chevronDown} size={14} /></Show></span>
    <span class="toolbar-subtitle" title={subtitle()}>{subtitle()}</span>
  </span>
  return (
    <Show when={placement()?.action || !props.title} fallback={<Heading />}>
      <button class="toolbar-sessions" aria-haspopup="dialog" aria-busy={(() => { const action = placement()?.action; return action?.kind === "command" && client.actions.commandWorking(client.state().sessionId, action.id) })() || undefined} onClick={() => {
        const action = placement()?.action
        if (action?.kind === "surface") client.openSurface(action.id)
        else if (action?.kind === "command") client.actions.invokeCommand(action.id)
      }}>
        <Heading chevron />
      </button>
    </Show>
  )
}
