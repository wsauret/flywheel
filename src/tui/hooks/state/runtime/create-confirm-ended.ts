import { createMemo, createSignal, type Accessor } from "solid-js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { BOTH_OPEN_RISK } from "../../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import { openedElsewhere, projectReleased } from "../../../../protocol/client/runtime/runtime-health.js"
import type { RuntimeHealth } from "../../../../protocol/runtime/app-service-types.js"
import type { TerminalAttach } from "../../../terminal-attach.js"
import type { TuiFaultAction } from "../../../tui-module.js"
import type { ShellServices } from "../shell-state.js"

/** The act that ends the refusal of a project which another system, such as a
 *  container, may have open: the person says that the other Flywheel ended, and
 *  this terminal opens the project (PI-INTERACTION-259). A released project can also reopen here. Nothing for any other
 *  fault, nothing while the other one is known to run, and nothing for a terminal on another machine, whose person cannot
 *  see what runs on that one. */
export function createConfirmEnded(deps: {
  readonly attach: TerminalAttach
  readonly health: Accessor<RuntimeHealth>
  readonly showToast: ShellServices["showToast"]
}): Accessor<TuiFaultAction | undefined> {
  const { attach } = deps
  if (attach.kind !== "local") return () => undefined
  const [busy, setBusy] = createSignal(false)
  /** When the owner that the notice names opened the project, unless that owner is known to run. */
  const since = createMemo(() => {
    const refusal = openedElsewhere(deps.health())
    return refusal === undefined || refusal.running ? undefined : refusal.since
  })
  const confirm = async (): Promise<void> => {
    const shown = since()
    if (busy() || shown === undefined) return
    setBusy(true)
    try {
      await attach.confirmEnded(shown)
    } catch (error) {
      deps.showToast({ message: `Could not open the project: ${errorMessage(error)}`, variant: "error" })
    } finally {
      setBusy(false)
    }
  }
  const action: TuiFaultAction = {
    label: "It has ended. Open the project",
    risk: BOTH_OPEN_RISK,
    busy,
    run: () => { void confirm() },
  }
  const open: TuiFaultAction = {
    label: "Open",
    risk: "This lane will own the project again.",
    busy,
    run: () => { if (projectReleased(deps.health())) attach.reopen?.() },
  }
  return () => {
    if (attach.reopen && projectReleased(deps.health())) return open
    return since() === undefined ? undefined : action
  }
}
