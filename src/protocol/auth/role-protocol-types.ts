import type { RuntimeSessionCursorIdentity, RuntimeSessionViewsResult, RuntimeUiPatchPayload } from "../runtime/runtime-ui-protocol-types.js"
import type { ModelSpeed } from "../../infra/providers/llm/models/model-speed.js"
import type { ModelSelectionSlot } from "./model-assignment-protocol-types.js"

export interface RuntimeRoleAssignmentEntry {
  readonly model: string
  /** Absent when the model takes no effort, so no label names one for it (PI-MODEL-044). */
  readonly effort?: string
  /** The speed that the role asks for. Absent is standard speed (PI-MODEL-106). */
  readonly speed?: ModelSpeed
  /** The role asks for Fast and the route that would serve it now offers it. Every label that says fast reads this. */
  readonly runsFast?: true
}

interface RuntimeRoleAssignments {
  readonly [role: string]: RuntimeRoleAssignmentEntry
}

/** The next-request selection and session-local edit target, resolved by the runtime. */
export interface RuntimeServingSeat {
  readonly slot: ModelSelectionSlot
  readonly selection?: RuntimeRoleAssignmentEntry
}

export interface RoleAssignmentView {
  readonly assignments: RuntimeRoleAssignments
  readonly serving?: RuntimeServingSeat
}

/** Read the runtime's serving selection without repeating request precedence. */
export function sessionServingSelection(view: RoleAssignmentView | undefined): RuntimeRoleAssignmentEntry | undefined {
  return view?.serving?.selection
}

/** What a label states after a seat's model: its effort when the model takes one, and `fast` while the seat runs fast
 *  (PI-MODEL-106). `runsFast` alone decides the last word, so a saved Fast that the serving route does not offer never
 *  shows. Empty when there is neither. */
export function modelSeatPace({ effort, runsFast }: Pick<RuntimeRoleAssignmentEntry, "effort" | "runsFast">): string {
  return [...(effort === undefined ? [] : [effort]), ...(runsFast ? ["fast"] : [])].join(" ")
}

/** The one label of a seat's model: the model, then what `modelSeatPace` states. */
export function modelSeatLabel(seat: Pick<RuntimeRoleAssignmentEntry, "model" | "effort" | "runsFast">): string {
  const pace = modelSeatPace(seat)
  return pace === "" ? seat.model : `${seat.model} ${pace}`
}

export function sessionServingLabel(view: RoleAssignmentView | undefined): string | undefined {
  const selection = sessionServingSelection(view)
  return selection === undefined ? undefined : modelSeatLabel(selection)
}

export type RuntimeRoleSnapshotResult = RuntimeSessionViewsResult<RoleAssignmentView>

export type RolePatchPayload =
  | { readonly kind: "roles.updated"; readonly roles: RoleAssignmentView }
  | { readonly kind: "roles.removed" }

export function rolesCursor(sessionId: string): RuntimeSessionCursorIdentity & { readonly domain: "roles" } {
  return { scope: "session", domain: "roles", sessionId }
}

export function isRolePayload(payload: RuntimeUiPatchPayload): payload is RolePatchPayload {
  return payload.kind === "roles.updated" || payload.kind === "roles.removed"
}
