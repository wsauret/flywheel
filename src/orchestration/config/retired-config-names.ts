import { canonicalModelId } from "../../infra/providers/model-id.js";
import type { RoleSettings } from "../session/metadata/schemas.js";

/** Roles with no successor. Ignore old assignments until normal stale-role pruning. */
export const REMOVED_ROLE_IDS: ReadonlySet<string> = new Set([
  // Remove the compaction conversion after 2027-04-01.
  "compactor", "summarizer",
  // Subagent work logs no longer use a model. Remove after 2027-06-12.
  "subagent-summary",
]);

const RENAMED_ROLE_IDS: ReadonlyMap<string, string> = new Map([
  ["step-worker", "workflow-agent"],
  ["step-agent", "workflow-agent"],
  ["skill-review", "learning-review"],
  ["shipper", "ship"],
]);

const RETIRED_SEAT_PREFIX = "step.";
const RETIRED_PERSONA_MARKER = ".agent.";

/** The current id of a role that a `FLYWHEEL_ROLES` table names. That table is
 *  the only reader: a person's environment can still hold the ids from before
 *  v0.1.0, which every release up to v0.1.7 accepted, and a refused table stops
 *  the start. A retired seat `step.<rest>` is `brief.<rest>`, and its
 *  `.agent.<role>` part is `.persona.<role>`.
 *  Compatibility: last written by v0.1.7. */
export function canonicalRoleId(roleId: string): string {
  const renamed = RENAMED_ROLE_IDS.get(roleId);
  if (renamed !== undefined) return renamed;
  if (!roleId.startsWith(RETIRED_SEAT_PREFIX)) return roleId;
  return `brief.${roleId.slice(RETIRED_SEAT_PREFIX.length).replace(RETIRED_PERSONA_MARKER, ".persona.")}`;
}

/** One role assignment table with each model id canonical. */
export function normalizeRoleAssignments(roles: RoleSettings): RoleSettings {
  const normalized: { [roleId: string]: RoleSettings[string] } = {};
  for (const [roleId, assignment] of Object.entries(roles)) {
    normalized[roleId] = {
      ...(assignment.model === undefined ? {} : { model: canonicalModelId(assignment.model) }),
      ...(assignment.effort === undefined ? {} : { effort: assignment.effort }),
      ...(assignment.providerOptions === undefined ? {} : { providerOptions: assignment.providerOptions }),
    };
  }
  return normalized;
}
