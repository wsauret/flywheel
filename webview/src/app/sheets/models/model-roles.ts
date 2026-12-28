import { modelAssignmentMark } from "../../../../../src/protocol/client/format.js"
import { modelSeatPace } from "../../../../../src/protocol/auth/role-protocol-types.js"
import type { ModelAssignmentExpected, ModelAssignmentRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"

/** The role browser's rows, as pure projections of what the runtime reports.
 *
 *  Flywheel does not run one model. It assigns a model and an effort per role:
 *  the chat that answers you, an agent of a workflow, the
 *  reviewer, the explorer, the implementer, the advisor, the background
 *  learner. The roles come from the runtime rather than from a list restated
 *  here: the registry that owns them sits behind imports that reach Bun, and a
 *  client cannot read it. */

export type ModelScope = { readonly kind: "defaults" } | { readonly kind: "session"; readonly sessionId: string }

export interface RoleDescriptor {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly group: string
  readonly family?: string
}

/** One seat the browser can change. */
export interface SeatRow {
  readonly roleId: string
  readonly family?: string | undefined
  readonly label: string
  readonly detail?: string
  /** The model, effort, and speed in force, or "not assigned". */
  readonly value: string
  readonly mark?: string | undefined
  readonly savedModel?: string
  /** The role's profile entry as the runtime read it, which a write of the
   *  seat expects. A seat that the runtime sent no row for has none. */
  readonly configured?: ModelAssignmentExpected
}

export interface SeatGroup {
  readonly title: string
  readonly rows: readonly SeatRow[]
}

function groupLabel(group: string): string {
  switch (group) {
    case "core": return "Core"
    case "agents": return "Agents"
    case "background": return "Background"
    default: return group
  }
}

/** The roles in the runtime's order, grouped under the runtime's group names. */
export function roleGroups(roles: readonly RoleDescriptor[], assignments: readonly ModelAssignmentRow[]): readonly SeatGroup[] {
  const groups: SeatGroup[] = []
  for (const role of roles) {
    const title = groupLabel(role.group)
    const assigned = assignments.find((row) => row.slot.kind === "role" && row.slot.roleId === role.id)
    const row: SeatRow = {
      roleId: role.id, label: role.label, family: role.family,
      detail: [role.description, assigned?.savedModel ? `Saved: ${assigned.savedModel}` : undefined].filter(Boolean).join(" · "),
      value: assigned ? [assigned.model, modelSeatPace(assigned)].filter(Boolean).join(" · ") : "not assigned",
      mark: assigned && modelAssignmentMark(assigned),
      savedModel: assigned?.savedModel,
      configured: assigned?.configured,
    }
    const last = groups[groups.length - 1]
    if (last !== undefined && last.title === title) groups[groups.length - 1] = { title, rows: [...last.rows, row] }
    else groups.push({ title, rows: [row] })
  }
  return groups
}

