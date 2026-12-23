import type { ModelSelectionSlot } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeRoleAssignmentEntry } from "../../../../../src/protocol/auth/role-protocol-types.js"

export const CHAT_SLOT: ModelSelectionSlot = { kind: "role", roleId: "chat" }

/** The seat in use as a label names it: its model, its effort, and whether it runs fast now. */
export type ActiveModel = Pick<RuntimeRoleAssignmentEntry, "model" | "effort" | "runsFast">
