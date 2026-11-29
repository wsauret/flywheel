import { useClient } from "../client-context.js"
import { Icon, ICONS } from "../controls/icons.js"

/** The project and machine a relay host is attached to, as one button that
 *  leads to the machines and their projects. The phone's session list and
 *  the wide rail both head with it, so the way to another project is the same
 *  on every width (PI-REMOTE-035). */
export function PlacementButton() {
  const client = useClient()
  const placement = () => client.stack?.placement()
  return (
    <button class="toolbar-sessions" aria-haspopup="dialog" aria-busy={(() => { const action = placement()?.action; return action?.kind === "command" && client.actions.commandWorking(client.state().sessionId, action.id) })() || undefined} onClick={() => {
      const action = placement()?.action
      if (action?.kind === "surface") client.openSurface(action.id)
      else if (action?.kind === "command") client.actions.invokeCommand(action.id)
    }}>
      <span class="toolbar-heading">
        <span class="toolbar-title">{placement()?.project ?? "Flywheel"}</span>
        <span class="toolbar-subtitle">{placement()?.machine ?? "No machine selected"}</span>
      </span>
      <Icon path={ICONS.chevronDown} />
    </button>
  )
}
