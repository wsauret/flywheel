import { isRecord, type UnknownRecord } from "../../../infra/guards/record.js";
import { canonicalModelId } from "../../../infra/providers/model-id.js";
import type { RoleSettings } from "../../session/metadata/schemas.js";

/** Roles with no successor. Ignore old assignments until normal stale-role pruning.
 *  Compatibility: last written by v0.1.5. */
export const REMOVED_ROLE_IDS: ReadonlySet<string> = new Set(["compactor", "summarizer", "subagent-summary"]);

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
      ...(assignment.speed === undefined ? {} : { speed: assignment.speed }),
      ...(assignment.providerOptions === undefined ? {} : { providerOptions: assignment.providerOptions }),
    };
  }
  return normalized;
}

/** The provider options that held a role's speed before the role had one of its own. */
const RETIRED_SPEED_FAMILIES = ["openai", "anthropic"] as const;

/** The option families of `role` that hold a retired `speed = "fast"`. `optionsKey` is the role's own key for its
 *  provider options, which the config file and the stored facts spell differently. */
export function retiredSpeedFamilies(role: UnknownRecord, optionsKey: "provider_options" | "providerOptions"): readonly string[] {
  const options = role[optionsKey];
  return isRecord(options) ? RETIRED_SPEED_FAMILIES.filter((family) => { const held = options[family]; return isRecord(held) && held.speed === "fast"; }) : [];
}

/** `role` with the speed that its provider options held as the role's own, or undefined when they held none. A speed
 *  that the role already states wins. Compatibility: last written by v0.1.7. */
export function withRoleSpeed(role: UnknownRecord, optionsKey: "provider_options" | "providerOptions"): UnknownRecord | undefined {
  const families = retiredSpeedFamilies(role, optionsKey);
  const options = role[optionsKey];
  if (families.length === 0 || !isRecord(options)) return undefined;
  const kept = Object.fromEntries(Object.entries(options).flatMap(([family, held]) => {
    if (!families.includes(family) || !isRecord(held)) return [[family, held]];
    const { speed: _moved, ...rest } = held;
    return Object.keys(rest).length === 0 ? [] : [[family, rest]];
  }));
  const { [optionsKey]: _options, ...rest } = role;
  return { speed: "fast", ...rest, ...(Object.keys(kept).length === 0 ? {} : { [optionsKey]: kept }) };
}
