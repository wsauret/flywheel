import { dirname } from "node:path";
import { AuthProfileStore, findLogicalAuthProfile } from "../../infra/providers/auth/store/auth-profile-store.js";
import { Log } from "../../infra/diagnostics/log.js";
import { configLines, findFieldIndex, keyPattern, removeAssignment, removeSemanticSubtree, rootEndIndex, upsertSemanticAssignment } from "./config-assignment.js";
import type { ConfigFileLocation, ConfigOwnership, ConfigReadResult } from "./config-file.js";
import { canonicalRoleId } from "./retired-config-names.js";
import { configRoleRetention, parentRoleId } from "./roles.js";

// Remove after 2027-10-16, when account-wide roles and model effort memory leave the compatibility window.
export function hasRetiredConfigTables(source: string): boolean {
  return retiredConfigTables(source).length > 0;
}

function retiredConfigTables(source: string): readonly ("roles" | "model_efforts")[] {
  try {
    const parsed: unknown = Bun.TOML.parse(source);
    return isRecord(parsed) ? (["roles", "model_efforts"] as const).filter((key) => Object.hasOwn(parsed, key)) : [];
  } catch {
    return [];
  }
}

/** Convert under already-held ownership. Validation precedes publication; returned text is committed, never a candidate. */
export function retireConfigTables(ownership: ConfigOwnership, validate: (text: string) => void, location: ConfigFileLocation): ConfigReadResult {
  const read = ownership.read();
  if (read.kind !== "text") return read;
  const tables = retiredConfigTables(read.text);
  if (tables.length === 0) return read;
  let next = tables.reduce((text, key) => removeSemanticSubtree(text, [key]), read.text);
  if (tables.includes("roles")) next = moveRootRoles(read.text, next, location);
  validate(next);
  const durability = ownership.write(next);
  for (const table of tables) {
    Log.create({ service: "config" }).warn(table === "roles"
      ? "Moved retired account-wide role settings into the auth profiles."
      : "Removed retired per-model effort memory; effort belongs to each role.", {
      code: table === "roles" ? "config-root-roles-retired" : "config-model-efforts-retired",
      ...(durability === undefined ? {} : { durability: "unconfirmed" }),
    });
  }
  return ownership.read();
}

const RETIRED_AUTO_DELETE_KEY = "auto_delete_session_days";

// Remove after 2027-06-10, when the account-wide automatic deletion of unused chats leaves the compatibility window.
/** `source` without the retired account-wide `auto_delete_session_days`,
 *  which made the sweep of every project delete. Every project is then off
 *  until the person turns it on in that project (PI-INTERACTION-065); no
 *  project value is written. The decoder ignores the key until it is gone, so
 *  no reader acts on it meanwhile. Only the root assignment goes: a key of the
 *  same name in another table stays. `days` is what the removed value turned
 *  on, 0 for a value that turned nothing on. Undefined when `source` states no
 *  such key or does not parse. */
export function withoutAccountAutoDelete(source: string): { readonly days: number; readonly text: string } | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(source);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, RETIRED_AUTO_DELETE_KEY)) return undefined;
  const value = parsed[RETIRED_AUTO_DELETE_KEY];
  const lines = configLines(source);
  // A root key precedes every table header, so its first assignment is the root one.
  const index = findFieldIndex(lines, 0, rootEndIndex(lines), keyPattern(RETIRED_AUTO_DELETE_KEY));
  if (index < 0) return undefined;
  removeAssignment(lines, index);
  return { days: typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0, text: lines.join("\n") };
}

function moveRootRoles(source: string, stripped: string, location: ConfigFileLocation): string {
  let next = stripped;
  const parsed: unknown = Bun.TOML.parse(source);
  if (!isRecord(parsed) || !isRecord(parsed.roles)) return next;
  const rootRoles = parsed.roles;
  const userDataRoot = location.userDataRoot ?? (location.configPath === undefined ? undefined : dirname(location.configPath));
  if (userDataRoot === undefined) throw new Error("config retirement requires an account data root or config path");
  const inspection = new AuthProfileStore(userDataRoot).inspect();
  const profiles = [...inspection.profiles];
  const logicalDefault = findLogicalAuthProfile(profiles, inspection.retirements, "default");
  if (logicalDefault !== undefined && !profiles.some(({ id }) => id === logicalDefault.id)) profiles.push(logicalDefault);
  for (const { id } of profiles) {
    const profile = isRecord(parsed.profiles) ? parsed.profiles[id] : undefined;
    const overrides = new Set(isRecord(profile) && isRecord(profile.roles) ? Object.keys(profile.roles).map(canonicalRoleId) : []);
    for (const [roleId, role] of Object.entries(rootRoles)) {
      const current = canonicalRoleId(roleId);
      if (configRoleRetention(current) !== "retained") continue;
      const parent = parentRoleId(current);
      // Original profile entries outrank both root entries; a copied root parent does not.
      if (overrides.has(current) || (parent !== undefined && overrides.has(parent))) continue;
      if ((current !== roleId && Object.hasOwn(rootRoles, current)) || !isRecord(role)) continue;
      // v0.0.12 selected a whole profile entry, not individual fields.
      for (const field of ["model", "effort"]) {
        if (role[field] !== undefined) next = upsertSemanticAssignment(next, ["profiles", id, "roles", current, field], JSON.stringify(role[field]));
      }
    }
  }
  return next;
}

function isRecord(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
