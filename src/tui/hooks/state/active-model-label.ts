import type { RuntimeChatDefault } from "../../../protocol/runtime/app-service-types.js"
import { modelSeatLabel, sessionServingSelection, type RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"
import { isModelTierReference } from "../../../protocol/auth/model-tier-reference.js"

/** Stands in place of the model of a chat whose model is not read yet, so the label keeps its place. */
export const UNREAD_MODEL_LABEL = "…"

/** Show the serving model, falling back to the new-session default while
 *  the assignment is absent or still a tier reference. */
export function sessionModelLabel(roles: RoleAssignmentView | undefined, globalDefaultChat: RuntimeChatDefault): string | undefined {
  const chat = sessionServingSelection(roles)
  if (chat && !isModelTierReference(chat.model)) return modelSeatLabel(chat)
  if (globalDefaultChat.kind === "pending") return undefined
  return globalDefaultChat.kind === "model" ? modelSeatLabel(globalDefaultChat) : "no model"
}
