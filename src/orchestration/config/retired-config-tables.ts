import { dirname } from "node:path";
import { isRecord, type UnknownRecord } from "../../infra/guards/record.js";
import { authProfileId } from "../../infra/platform/auth-profile-id.js";
import { AuthProfileStore, findLogicalAuthProfile } from "../../infra/providers/auth/store/auth-profile-store.js";
import { Log } from "../../infra/diagnostics/log.js";
import { configLines, escapeTomlString, findFieldIndex, keyPattern, patchSemanticAssignment, quoteTomlKey, removeAssignment, removeSemanticSubtree, rewriteSemanticAssignmentKeys, rootEndIndex, upsertSemanticAssignment } from "./config-assignment.js";
import { installedConfigSections, profileModuleSectionKeys } from "./schema/config-section.js";
import type { ConfigFileLocation, ConfigOwnership, ConfigReadResult } from "./config-file.js";
import { canonicalRoleId, renameTables } from "./retired-config-names.js";
import { configRoleRetention, parentRoleId } from "./roles.js";

/** Whether a file needs a conversion under config ownership before decoding. */
export function hasRetiredConfigTables(source: string): boolean {
  const retired = retiredConfigTables(source);
  return retired !== undefined && statesRetired(retired);
}

function statesRetired({ tables, settings }: NonNullable<ReturnType<typeof retiredConfigTables>>): boolean {
  return tables.length > 0 || settings.length > 0;
}

function retiredConfigTables(source: string) {
  const parsed = parseConfig(source);
  if (parsed === undefined) return undefined;
  // Remove after 2027-10-16, when account-wide roles and model effort memory leave the compatibility window.
  const tables = (["roles", "model_efforts"] as const).filter((key) => Object.hasOwn(parsed, key));
  const settings = installedConfigSections().flatMap(({ key, retiredAccountSetting }) => {
    const section = parsed[key];
    return retiredAccountSetting && isRecord(section) && Object.hasOwn(section, retiredAccountSetting.key)
      ? [{ section, sectionKey: key, ...retiredAccountSetting }] : [];
  });
  return { tables, settings, parsed };
}

/** `source` with every auth profile named by its id: the profile tables, those of the module sections, and the project
 *  bindings. An earlier release wrote the name as the person typed it. A decode reads through this, and a commit writes
 *  it, so a setting is read from and written to one table. Text that does not parse comes back unchanged.
 *  Compatibility: last written by v0.1.7. */
export function canonicalizeProfileIds(source: string): string {
  const parsed = parseConfig(source);
  if (parsed === undefined) return source;
  const sections = [{ path: ["profiles"], profiles: parsed.profiles }, ...Array.from(profileModuleSectionKeys(), (key) => {
    const section = parsed[key];
    return { path: [key, "profiles"], profiles: isRecord(section) ? section.profiles : undefined };
  })];
  const renamed = sections.reduce((text, { path, profiles }) => isRecord(profiles) ? renameTables(text, path, Object.keys(profiles), authProfileId) : text, source);
  const bindings = isRecord(parsed.auth) && isRecord(parsed.auth.project_profiles) ? Object.entries(parsed.auth.project_profiles) : [];
  return bindings.reduce((text, [projectRoot, bound]) => typeof bound !== "string" || authProfileId(bound) === bound ? text
    : patchSemanticAssignment(text, ["auth", "project_profiles", projectRoot], `"${escapeTomlString(authProfileId(bound))}"`) ?? text, renamed);
}

function parseConfig(source: string): UnknownRecord | undefined {
  try {
    const parsed: unknown = Bun.TOML.parse(source);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `source` with each retired account-wide table and setting removed, and the roles and values that they state written
 *  to each profile of `profileIds` that states none of its own. `source` names its profiles by id. Text that states no
 *  retired table or setting, or that does not parse, comes back unchanged. Throws for a retired setting that no profile
 *  can take. */
export function convertRetiredConfigTables(source: string, profileIds: readonly string[]): string {
  const retired = retiredConfigTables(source);
  return retired === undefined ? source : withoutRetiredTables(source, retired, profileIds);
}

/** Convert under already-held ownership. Validation precedes publication; returned text is committed, never a candidate. */
export function retireConfigTables(ownership: ConfigOwnership, validate: (text: string) => void, location: ConfigFileLocation): ConfigReadResult {
  const read = ownership.read();
  if (read.kind !== "text") return read;
  const source = canonicalizeProfileIds(read.text);
  const retired = retiredConfigTables(source);
  if (retired === undefined || (source === read.text && !statesRetired(retired))) return read;
  const { tables, settings } = retired;
  const ids = tables.includes("roles") || settings.length ? existingProfileIds(location) : [];
  const next = withoutRetiredTables(source, retired, ids);
  validate(next);
  const durability = ownership.write(next);
  if (source !== read.text) {
    Log.create({ service: "config" }).info("Named auth profiles by their lowercase ids.", durability === undefined ? {} : { durability: "unconfirmed" });
  }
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

function withoutRetiredTables(source: string, { tables, settings, parsed }: NonNullable<ReturnType<typeof retiredConfigTables>>, ids: readonly string[]): string {
  let next = tables.reduce((text, key) => removeSemanticSubtree(text, [key]), source);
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
  return next;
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
  const parsed = parseConfig(source);
  if (parsed === undefined || !Object.hasOwn(parsed, RETIRED_AUTO_DELETE_KEY)) return undefined;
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

