import { dirname } from "node:path";
import { isRecord, type UnknownRecord } from "../../infra/guards/record.js";
import { AuthProfileStore, findLogicalAuthProfile } from "../../infra/providers/auth/store/auth-profile-store.js";
import { Log } from "../../infra/diagnostics/log.js";
import { configLines, findFieldIndex, keyPattern, quoteTomlKey, removeAssignment, removeSemanticSubtree, rewriteSemanticAssignmentKeys, rootEndIndex, upsertSemanticAssignment } from "./config-assignment.js";
import { installedConfigSections } from "./schema/config-section.js";
import type { ConfigFileLocation, ConfigOwnership, ConfigReadResult } from "./config-file.js";
import { canonicalRoleId } from "./retired-config-names.js";
import { configRoleRetention, parentRoleId } from "./roles.js";

/** Whether a file needs a conversion under config ownership before decoding. */
export function hasRetiredConfigTables(source: string): boolean {
  return retiredConfigTables(source) !== undefined;
}

function retiredConfigTables(source: string) {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(source);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  // Remove after 2027-10-16, when account-wide roles and model effort memory leave the compatibility window.
  const tables = (["roles", "model_efforts"] as const).filter((key) => Object.hasOwn(parsed, key));
  const settings = installedConfigSections().flatMap(({ key, retiredAccountSetting }) => {
    const section = parsed[key];
    return retiredAccountSetting && isRecord(section) && Object.hasOwn(section, retiredAccountSetting.key)
      ? [{ section, sectionKey: key, ...retiredAccountSetting }] : [];
  });
  return tables.length || settings.length ? { tables, settings, parsed } : undefined;
}

/** Convert under already-held ownership. Validation precedes publication; returned text is committed, never a candidate. */
export function retireConfigTables(ownership: ConfigOwnership, validate: (text: string) => void, location: ConfigFileLocation): ConfigReadResult {
  const read = ownership.read();
  if (read.kind !== "text") return read;
  const retired = retiredConfigTables(read.text);
  if (!retired) return read;
  const { tables, settings, parsed } = retired;
  let next = tables.reduce((text, key) => removeSemanticSubtree(text, [key]), read.text);
  const ids = tables.includes("roles") || settings.length ? existingProfileIds(location) : [];
  if (tables.includes("roles")) next = moveRootRoles(parsed, next, ids);
  for (const { section, sectionKey, key, toProfileValue } of settings) {
    const value = toProfileValue(section[key]);
    const profiles = section.profiles;
    const path = [sectionKey, key];
    // Keep the comment on a standalone assignment. An existing profiles table
    // can be inline or explicit, so its editor must choose the insertion point.
    const first = profiles === undefined ? ids[0] : undefined;
    next = first === undefined
      ? removeSemanticSubtree(next, path)
      : rewriteSemanticAssignmentKeys(next, [{ path, replacement: `profiles.${quoteTomlKey(first)}.${quoteTomlKey(key)}` }]);
    for (const id of ids) {
      const profile = isRecord(profiles) ? profiles[id] : undefined;
      if (isRecord(profile) && Object.hasOwn(profile, key)) continue;
      if (id === first && value === section[key]) continue;
      next = upsertSemanticAssignment(next, [sectionKey, "profiles", id, key], JSON.stringify(value));
    }
  }
  validate(next);
  const durability = ownership.write(next);
  for (const { sectionKey, key } of settings) {
    Log.create({ service: "config" }).info("Moved account setting to auth profiles.", {
      sectionKey, key, profileCount: ids.length, ...(durability === undefined ? {} : { durability: "unconfirmed" }),
    });
  }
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

function existingProfileIds(location: ConfigFileLocation): readonly string[] {
  const userDataRoot = location.userDataRoot ?? (location.configPath === undefined ? undefined : dirname(location.configPath));
  if (userDataRoot === undefined) throw new Error("config retirement requires an account data root or config path");
  const inspection = new AuthProfileStore(userDataRoot).inspect();
  const profiles = [...inspection.profiles];
  const logicalDefault = findLogicalAuthProfile(profiles, inspection.retirements, "default");
  if (logicalDefault !== undefined && !profiles.some(({ id }) => id === logicalDefault.id)) profiles.push(logicalDefault);
  return profiles.map(({ id }) => id);
}

function moveRootRoles(parsed: UnknownRecord, stripped: string, ids: readonly string[]): string {
  let next = stripped;
  if (!isRecord(parsed.roles)) return next;
  const rootRoles = parsed.roles;
  for (const id of ids) {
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

