import { createComponent, createEffect, on } from "solid-js"
import { refusalStands } from "../../../../../src/protocol/runtime/app-service-types.js"
import { isInterruptible, offeredSessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import { useClient, type ClientContextValue } from "../../client-context.js"
import { runSessionControl, useSessionActions } from "../session-actions.js"
import { PreviewSheet } from "../preview/session-preview.js"

/** Only the destination's catalog can admit an action. A plain open is
 *  already the initial session selection, not another tap on that session. */
export function AccountArrival() {
  const client = useClient()
  const target = client.host.initialAccountTarget
  if (!client.account || !target) return null
  let handled = false
  const visits = client.account.host.goBack !== undefined && target.kind === "session" && target.action === "preview"
  createEffect(on(() => client.state().stage !== "starting" && !refusalStands(client.state().health), ready => {
    if (!ready || handled) return
    handled = true
    // The visit for a live preview lasts until its sheet closes, so a reload in between opens the sheet again.
    if (visits) return previewVisit(client, target.sessionId)
    client.host.onAccountTargetHandled?.()
    if (target.kind === "new") {
      client.actions.newSession()
      client.stack?.openChat()
      return
    }
    if (target.kind === "search") {
      client.openSheet("sessions")
      return
    }
    const { sessionId, action } = target
    if (!action) return
    if (!client.state().sessions.some(session => session.id === sessionId)) {
      client.report("warning", "This session is no longer available.")
      return
    }
    const actions = useSessionActions()
    switch (action) {
      case "interrupt":
      case "resume":
        void runOnArrival(client, sessionId, action, actions.onSelect)
        return
      case "preview": return actions.onPreview?.(sessionId)
      case "rename": return actions.onRename?.(sessionId)
      case "delete": return actions.onDelete?.(sessionId)
      case "markRead": return actions.onMarkRead?.(sessionId)
      case "markUnread": return actions.onMarkUnread?.(sessionId)
      case "close": return actions.onClose?.(sessionId)
    }
  }))
  return null
}

/** Shows the live preview that this page visits the project for. Closing it returns to the page that the person came
 *  from, with its session, draft and reading place. A control of the sheet ends the visit in this project instead. */
function previewVisit(client: ClientContextValue, sessionId: string): void {
  const stay = () => client.host.onAccountTargetHandled?.()
  if (!client.state().sessions.some(session => session.id === sessionId)) {
    stay()
    client.report("warning", "This session is no longer available.")
    return
  }
  const actions = useSessionActions()
  client.openLocalSheet(() => createComponent(PreviewSheet, {
    id: sessionId, actions: { ...actions, onSelect: id => { stay(); actions.onSelect(id) } },
    dismiss: () => { stay(); client.closeSheet() },
    onClose: () => { stay(); client.closeSheet(); client.account!.host.goBack!() },
  }))
}

/** The feed offers a control, but only the destination knows whether the
 *  turn still runs or can still resume. Never substitute the other action. */
async function runOnArrival(client: ClientContextValue, sessionId: string, action: "interrupt" | "resume", select: (id: string) => void) {
  const project = client.account!.host.projectId
  const detail = await client.connection.query({ type: "sessionDetail", sessionId }).catch(() => undefined)
  if (client.signal.aborted || client.account!.host.projectId !== project) return
  if (!detail) {
    client.report("warning", `Could not check whether this session can ${action}. Try again.`)
    return
  }
  const { view } = detail
  if (view?.kind !== "chat" || offeredSessionControls(view.row, isInterruptible(view.status)).primary !== action) {
    client.report("warning", "This action is no longer available.")
    return
  }
  await runSessionControl(client, sessionId, action, select)
}
