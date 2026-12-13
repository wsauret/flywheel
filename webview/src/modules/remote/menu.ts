import type { ClientContextValue } from "../../app/client-context.js"
import type { WebMenuRow, WebMenuRows } from "../../web-module.js"
import { pushRegistration } from "./push-registration.js"

export const MACHINES_SURFACE = "runtimes"

/** The host's paired machines. The runtime contributes the pairing destination itself. */
export function remoteSettings(client: ClientContextValue): readonly WebMenuRows["settings"][] {
  return client.host.capabilities.remote
    ? [{ id: "runtimes", topic: "Remote devices", label: "Machines", description: "The machines this device is paired with", run: () => client.openSurface(MACHINES_SURFACE) }]
    : []
}

/** The command panel also offers push registration when the host supports it. */
export function remoteMenu(client: ClientContextValue): readonly WebMenuRow[] {
  const rows: WebMenuRow[] = [...remoteSettings(client)]
  const remote = client.state().modules.remote ?? undefined
  if (!client.host.capabilities.push || !client.host.capabilities.remote || !remote?.pushPublicKey) return rows
  const registration = pushRegistration(client)
  if (!registration) return rows
  rows.push({
    id: "push", label: "Notify this device",
    keepOpen: true,
    value: registration.state().kind,
    working: registration.busy(),
    run: () => { void registration.enable() },
  })
  return rows
}

