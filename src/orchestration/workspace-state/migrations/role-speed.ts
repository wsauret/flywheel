import { isRecord } from "../../../infra/guards/record.js"
import type { EventPayload } from "../../../infra/substrate/store/event-store-types.js"
import { withRoleSpeed } from "../../config/conversion/retired-config-names.js"
import { unreadableWhenRefused, type FactUpgrade } from "./engine.js"

/** Each stored role with its speed out of its provider options, or undefined when none of them held one. */
function rolesWithSpeed(roles: unknown): EventPayload | undefined {
  if (!isRecord(roles)) return undefined
  let moved = false
  const converted = Object.fromEntries(Object.entries(roles).map(([roleId, role]) => {
    const next = isRecord(role) ? withRoleSpeed(role, "providerOptions") : undefined
    moved ||= next !== undefined
    return [roleId, next ?? role]
  }))
  return moved ? converted : undefined
}

/** A stored role snapshot (`RoleAssignmentSnapshotSchema`) with its speeds moved, or undefined when it held none. */
export function snapshotWithSpeed(snapshot: unknown): EventPayload | undefined {
  if (!isRecord(snapshot)) return undefined
  const defaults = rolesWithSpeed(snapshot.defaults)
  const overrides = rolesWithSpeed(snapshot.overrides)
  if (defaults === undefined && overrides === undefined) return undefined
  return { ...snapshot, ...(defaults === undefined ? {} : { defaults }), ...(overrides === undefined ? {} : { overrides }) }
}

/** Rewrites one role-carrying fact in place. The version stays: a role without a stored speed has the same shape before
 *  and after, so only the rows that hold the retired option change, and an earlier build still reads all others.
 *  `convert` answers undefined for a payload without one, and `parse` proves the rewritten fact.
 *  Compatibility: last written by v0.1.7. */
export function roleSpeedUpgrade(type: string, version: number, convert: (payload: EventPayload) => EventPayload | undefined, parse: (value: unknown) => void): FactUpgrade {
  return unreadableWhenRefused({
    type, fromVersion: version, mark: '"speed":"fast"',
    rebuild(payload, actor) {
      const converted = convert(payload)
      if (converted === undefined) return { kind: "unreadable" }
      parse({ type, version, actor, payload: converted })
      return { version, actor, payload: converted }
    },
  })
}
