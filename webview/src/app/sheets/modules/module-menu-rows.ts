import { webModuleEnabled, type WebMenuRows } from "../../../web-module.js"
import type { ClientContextValue } from "../../client-context.js"

/** The menu rows of each enabled module of `client`, for the command panel
 *  or the complete settings sheet. */
export function moduleMenuRows<K extends keyof WebMenuRows>(client: ClientContextValue, location: K, enabled = client.state().settings?.moduleIds): readonly WebMenuRows[K][] {
  return client.modules.flatMap((module) => webModuleEnabled(module.id, enabled) ? module.menu?.[location]?.(client) ?? [] : [])
}
