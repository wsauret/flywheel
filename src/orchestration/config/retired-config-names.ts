import { canonicalModelId } from "../../infra/providers/model-id.js";
import type { RoleSettings } from "../session/metadata/schemas.js";

/** Retired role ids: the spellings that the `FLYWHEEL_ROLES` table and stored
 *  session role snapshots may carry, and the one function that maps each to its
 *  current id. The config file is not one of its readers: a retired id in a
 *  profile's role table is an unknown role there.
 *
 *  The workflow seats took their current names on 2026-10-16: `step-worker`
 *  and `step-agent` are the Workflow Agent. Remove those two after 2027-04-30, and the shipper
 *  spelling after 2027-03-18. */
const RETIRED_ROLE_IDS = new Map<string, string>([
  ["step-worker", "workflow-agent"],
  ["step-agent", "workflow-agent"],
  ["skill-review", "learning-review"],
  ["shipper", "ship"],
]);

/** Roles with no successor. Ignore old assignments until normal stale-role pruning. */
export const REMOVED_ROLE_IDS: ReadonlySet<string> = new Set([
  // Remove the compaction conversion after 2027-04-01.
  "compactor", "summarizer",
  // Subagent work logs no longer use a model. Remove after 2027-06-12.
  "subagent-summary",
]);

const RETIRED_SEAT_PREFIX = "step.";
const RETIRED_PERSONA_MARKER = ".agent.";

/** The current spelling of a workflow seat that a snapshot or a
 *  `FLYWHEEL_ROLES` table from before 2026-10-16 wrote: `step.<briefId>` is `brief.<briefId>`,
 *  `step.<briefId>.agent.<role>` is `brief.<briefId>.persona.<role>`, and
 *  `step.<briefId>.at.<definitionId>`, with or without `.model` or
 *  `.effort`, is `brief.<briefId>.at.<definitionId>`. Each stored record
 *  key is the old step id, so a record seat keeps its place. Remove after
 *  2027-04-30. */
function currentWorkflowSeat(roleId: string): string | undefined {
  if (!roleId.startsWith(RETIRED_SEAT_PREFIX)) return undefined;
  const scoped = roleId.slice(RETIRED_SEAT_PREFIX.length);
  const marker = scoped.indexOf(RETIRED_PERSONA_MARKER);
  const seat = marker < 0 ? scoped : `${scoped.slice(0, marker)}.persona.${scoped.slice(marker + RETIRED_PERSONA_MARKER.length)}`;
  return `brief.${seat}`;
}

export function canonicalRoleId(roleId: string): string {
  return RETIRED_ROLE_IDS.get(roleId) ?? currentWorkflowSeat(roleId) ?? roleId;
}

/** One role assignment table in canonical form: each model id canonical,
 *  and each role id current (refer to `canonicalRoleId`), so a snapshot
 *  that a run stored under a retired seat name reads as its current seat.
 *  A table that holds both spellings of one seat keeps the current one. */
export function normalizeRoleAssignments(roles: RoleSettings): RoleSettings {
  const normalized: { [roleId: string]: RoleSettings[string] } = {};
  for (const [roleId, assignment] of Object.entries(roles)) {
    const current = canonicalRoleId(roleId);
    if (current !== roleId && Object.hasOwn(roles, current)) continue;
    normalized[current] = {
      ...(assignment.model === undefined ? {} : { model: canonicalModelId(assignment.model) }),
      ...(assignment.effort === undefined ? {} : { effort: assignment.effort }),
      ...(assignment.providerOptions === undefined ? {} : { providerOptions: assignment.providerOptions }),
    };
  }
  return normalized;
}
