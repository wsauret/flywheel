import type { RuntimeConfigOwner } from "../../config/runtime-config-owner.js"
import { getSharedProviderAvailability } from "../../agent-runtime/llm/routing/shared-provider-availability.js"
import type { CapacityWake, CapacityWaitLedger } from "../../session/control/capacity-wait.js"

/** The executor's capacity waits, as the auth runtime rechecks them. */
export type CapacityWaits = Pick<CapacityWaitLedger, "recheck" | "wakeWhenServing">

/** When the auth runtime rechecks the executor's capacity waits (PI-MODEL-039). */
interface CapacityWaitRechecks {
  /** Once the runtimes hold an authentication or model admission change: only a wait whose model `serves` now ends,
   *  and the rest keep waiting. */
  afterAuthChange(): void
  dispose(): Promise<void>
}

/** Rechecks the capacity waits after each authentication change and each change of the profiles config. A change of
 *  a profile's role settings ends every wait, so each agent resolves its role again; any other change of a profile,
 *  such as its training routes, can only change what serves. Between those, a wait ends as soon as its model serves
 *  again: each change of the shared availability authority, such as a usage reading that any process published,
 *  checks the waiting models. */
export function capacityWaitRechecks(
  runtimeConfig: Pick<RuntimeConfigOwner, "snapshot" | "subscribe">,
  capacityWaits: CapacityWaits,
  serving: Pick<CapacityWake, "serves" | "servingKey">,
): CapacityWaitRechecks {
  const { serves } = serving
  const rolesOf = (profiles: ReturnType<RuntimeConfigOwner["snapshot"]>["config"]["profiles"]) =>
    JSON.stringify(Object.entries(profiles).map(([id, profile]) => [id, profile.roles]))
  let roles = rolesOf(runtimeConfig.snapshot().config.profiles)
  const unsubscribe = runtimeConfig.subscribe("profiles", ({ config }) => {
    const changed = rolesOf(config.profiles)
    capacityWaits.recheck(changed === roles ? serves : undefined)
    roles = changed
  })
  const release = capacityWaits.wakeWhenServing({ ...serving, watch: (onChange) => getSharedProviderAvailability().subscribeRevision(onChange) })
  return {
    afterAuthChange: () => { capacityWaits.recheck(serves) },
    dispose: async () => {
      release()
      await unsubscribe()
    },
  }
}
