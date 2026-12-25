import { createMemo, from, type Accessor } from "solid-js"
import { runtimeFaultCopy, type ReleaseInstall, type RuntimeFaultCopy } from "../../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import { openedElsewhere } from "../../../../protocol/client/runtime/runtime-health.js"
import type { RuntimeHealth } from "../../../../protocol/runtime/app-service-types.js"
import { useTickPool } from "../../../context/tick-pool-context.js"
import { faultReach, type TerminalAttach } from "../../../terminal-attach.js"
import type { TuiFaultAction, TuiFaultNotice } from "../../../tui-module.js"

/** The one notice a runtime that is not healthy gets: never a recovery in
 *  progress, only a fault, with the runtime's own cause when it reported one
 *  and the remedy for this lane or remote machine, or a process for this
 *  project that Flywheel starts again, with how it last stopped. A relay
 *  terminal that installs the machine's release says so in the same notice,
 *  and says why when it could not (PI-REMOTE-016). */
export function createFaultNotice(deps: {
  readonly attach: TerminalAttach
  readonly health: Accessor<RuntimeHealth>
  /** The act that ends the fault, while there is one. */
  readonly action: Accessor<TuiFaultAction | undefined>
  /** Adds what the installed modules show with a fault. */
  readonly compose: (copy: RuntimeFaultCopy, health: RuntimeHealth) => TuiFaultNotice
}): Accessor<TuiFaultNotice | null> {
  const { attach } = deps
  const releaseInstall = attach.kind === "relay" ? from<ReleaseInstall | undefined>((set) => attach.install.subscribe((install) => set(install))) : () => undefined
  // A project that another system has open can stay refused for days with one
  // unchanged health, and the person judges by the age in the notice whether
  // the other Flywheel ended.
  const minute = useTickPool().createSharedTick(60_000, () => openedElsewhere(deps.health()) !== undefined)
  return createMemo(() => {
    minute()
    const health = deps.health()
    if (health.kind === "healthy") return null
    const notice = deps.compose(runtimeFaultCopy(health, faultReach(attach, releaseInstall())), health)
    const action = deps.action()
    return action === undefined ? notice : { ...notice, action }
  })
}
