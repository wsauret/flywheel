import { childCancelConfirmation } from "../../../../src/protocol/client/work/session-controls.js"
import type { ConfirmRequest } from "../client-context.js"

/** The question every web control that cancels the child `name` names asks
 *  first (PI-INTERACTION-095). Cancel takes the focus, because a canceled
 *  child is final. */
export function childCancelRequest(name: string): ConfirmRequest {
  const copy = childCancelConfirmation(name)
  return { title: copy.title, detail: copy.detail, confirmLabel: copy.confirmLabel, cancelLabel: copy.keepLabel, destructive: true, cancelByDefault: true }
}
