import type { ChildCancelOptions } from "../../../protocol/client/work/session-controls.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { toolProcess } from "../../../protocol/client/chat/transcript/transcript-model.js"
import type { RowProcessControls } from "../../transcript/output-blocks/stop-affordance.js"
import type { ShellServices, ShellSignals } from "../state/shell-state.js"

interface SessionProcessControlDeps {
  readonly appService: Pick<RuntimeClient, "dispatch">
  readonly signals: Pick<ShellSignals, "statusView">
  readonly showToast: ShellServices["showToast"]
  /** Asks the person to confirm the Cancel of the child that `name` names. */
  readonly confirmCancel: (name: string, options?: ChildCancelOptions) => Promise<boolean>
}

/** The process controls of one session's transcript rows. The controls hold
 *  no reactive computation: each answer is a plain read of the session's
 *  live status, so a caller may ask for them, and ask them, in any scope. */
export function createSessionProcessControls(deps: SessionProcessControlDeps): (sessionId: string) => RowProcessControls {
  return (sessionId) => {
    const status = () => deps.signals.statusView(sessionId)
    return {
      status,
      onDetach: (toolUseId) => {
        if (!toolProcess(status(), toolUseId).held) return
        void deps.appService.dispatch({ type: "bash.detach", sessionId, toolUseId })
      },
      onStop: (toolUseId) => {
        if (!toolProcess(status(), toolUseId).managed) return
        void terminateBackgroundWork(deps, sessionId, toolUseId)
      },
      // A child's Cancel ends the parent's tool call it answers: the parent is
      // this transcript's session, and the call is the card's. A Cancel is
      // final, so it waits for the person's confirmation.
      onStopChild: (toolUseId, name, options) => {
        void deps.confirmCancel(name, options)
          .then((confirmed) => confirmed ? terminateBackgroundWork(deps, sessionId, toolUseId) : undefined)
          .catch((cause: unknown) => deps.showToast({ message: errorMessage(cause), variant: "error" }))
      },
    }
  }
}

/** Never throws: the inline transcript stop affordance fire-and-forgets
 *  this. A refusal shows the runtime's reason, and the stop affordance
 *  disappearing is the success feedback. */
async function terminateBackgroundWork(deps: SessionProcessControlDeps, sessionId: string, toolUseId: string): Promise<void> {
  try {
    const result = await deps.appService.dispatch({ type: "background.terminate", sessionId, toolUseId })
    if (!result.ok) deps.showToast({ message: result.error, variant: "error" })
  } catch (err) {
    deps.showToast({ message: errorMessage(err), variant: "error" })
  }
}
