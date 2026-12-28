import { dirname } from "node:path";
import { isRecord, type UnknownRecord } from "../../../infra/guards/record.js";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { authProfileId } from "../../../infra/platform/auth-profile-id.js";
import { AuthProfileStore, findLogicalAuthProfile } from "../../../infra/providers/auth/store/auth-profile-store.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { configLines, findFieldIndex, keyPattern, patchSemanticAssignment, quoteTomlKey, removeAssignment, removeSemanticSubtree, renameSemanticTable, rewriteSemanticAssignmentKeys, rootEndIndex, upsertSemanticAssignment } from "../config-assignment.js";
import { installedConfigSections, profileModuleSectionKeys } from "../schema/config-section.js";
import { retiredSpeedFamilies } from "./retired-config-names.js";
import type { ConfigFileLocation, ConfigOwnership, ConfigReadResult } from "../config-file.js";

const log = Log.create({ service: "config" });

/** Whether a file needs a conversion under config ownership before decoding. */
export function hasRetiredConfig(source: string): boolean {
  const parsed = parseTable(source);
  return withCurrentValues(source) !== source || (parsed !== undefined && retiredAccountSettings(parsed).length > 0);
}

function parseTable(source: string): UnknownRecord | undefined {
  try {
    const parsed: unknown = Bun.TOML.parse(source);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Convert under already-held ownership, in one publication. `validate` throws on text that the decoder refuses, and it
 *  judges the converted text before the write, so a file with another fault keeps its bytes until the person corrects
 *  it. A file that is not rewritten still reads with its current values, but an account setting that did not move throws:
 *  it is never returned uncommitted. */
export function convertRetiredConfig(ownership: ConfigOwnership, validate: (text: string) => void, location: ConfigFileLocation): ConfigReadResult {
  const read = ownership.read();
  if (read.kind !== "text") return read;
  const current = withCurrentValues(read.text);
  const settings = retiredAccountSettings(parseTable(current) ?? {});
  if (current === read.text && settings.length === 0) return read;
  const ids = settings.length === 0 ? [] : existingProfileIds(location);
  const next = withMovedAccountSettings(current, ids);
  let durability: Error | undefined;
  try {
    validate(next);
    durability = ownership.write(next);
  } catch (error) {
    if (settings.length > 0) throw error;
    reportUnconverted(read.text, error);
    return { kind: "text", text: current };
  }
  const unconfirmed = durability === undefined ? {} : { durability: "unconfirmed" };
  if (current !== read.text) log.info("Rewrote configuration values to their current spelling.", { bytesBefore: read.text.length, bytesAfter: current.length, ...unconfirmed });
  for (const { sectionKey, key } of settings) {
    log.info("Moved account setting to auth profiles.", { sectionKey, key, profileCount: ids.length, ...unconfirmed });
  }
  return ownership.read();
}

/** `source` with each retired account setting moved to every profile of `ids` that states none of its own. Text that states
 *  no such setting comes back unchanged. Throws for a setting whose value no profile can take. */
export function withMovedAccountSettings(source: string, ids: readonly string[]): string {
  let next = source;
  for (const { section, sectionKey, key, toProfileValue } of retiredAccountSettings(parseTable(source) ?? {})) {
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

function retiredAccountSettings(parsed: UnknownRecord) {
  return installedConfigSections().flatMap(({ key, retiredAccountSetting }) => {
    const section = parsed[key];
    return retiredAccountSetting && isRecord(section) && Object.hasOwn(section, retiredAccountSetting.key)
      ? [{ section, sectionKey: key, ...retiredAccountSetting }] : [];
  });
}

const RENAMED_THEME_IDS: ReadonlyMap<unknown, string> = new Map([["amp", "azure"], ["codex", "twilight"], ["cursor", "charcoal"], ["opencode", "peach"]]);

/** `source` with every value that has another spelling now: an auth profile that an earlier release named as the person
 *  typed it, which is now its lowercase id, the speed of a role that its provider options held, Show build of one project, a renamed theme id, the module id `benchmark`, which is now `development`, and
 *  `false` for a provider setting that is off, which is now 0. Every other byte stays. The releases that stopped saving
 *  these values kept reading them in place, so a file can hold them after any of those releases. A command that only reads
 *  the file uses this in memory. A value that the file states more than once stays as it is, and the decoder judges it.
 *  Compatibility: last written by v0.1.7. */
export function withCurrentValues(source: string): string {
  let text = source;
  try {
    text = withProfileIds(source);
    text = withRoleSpeeds(text);
    text = withAccountShowBuild(text);
    return respelledValues(parseTable(text) ?? {}).reduce((next, { path, literal }) => patchSemanticAssignment(next, path, literal) ?? next, text);
  } catch {
    return text;
  }
}

/** Moves each role's `provider_options.openai.speed` and `provider_options.anthropic.speed` to the role's own `speed`
 *  (PI-MODEL-106). The first release that no longer reads the options converts them; a value other than "fast" stays,
 *  and the decoder reports it. */
function withRoleSpeeds(source: string): string {
  let next = source;
  for (const [profileId, profile] of tables(parseTable(source)?.profiles)) {
    for (const [roleId, role] of tables(profile.roles)) {
      const path = ["profiles", profileId, "roles", roleId];
      const retired = retiredSpeedFamilies(role, "provider_options");
      if (retired.length === 0) continue;
      if (!Object.hasOwn(role, "speed")) next = upsertSemanticAssignment(next, [...path, "speed"], '"fast"');
      for (const family of retired) next = removeSemanticSubtree(next, [...path, "provider_options", family, "speed"]);
    }
  }
  return next;
}

/** Moves `show_build` from the project tables to the one account setting, which is on when any project had it on
 *  (PI-INTERACTION-113). An account value that the file already states wins, so a release that still writes a project's
 *  key cannot undo it. A project table that holds nothing else goes too. A value that is no boolean stays, and the
 *  decoder reports it.
 *  Compatibility: last written by v0.1.7. */
function withAccountShowBuild(source: string): string {
  const parsed = parseTable(source) ?? {};
  const projects = tables(parsed.projects).filter(([, project]) => typeof project.show_build === "boolean");
  const next = projects.reduce((text, [root, project]) =>
    removeSemanticSubtree(text, Object.keys(project).length === 1 ? ["projects", root] : ["projects", root, "show_build"]), source);
  return Object.hasOwn(parsed, "show_build") || !projects.some(([, project]) => project.show_build)
    ? next
    : upsertSemanticAssignment(next, ["show_build"], "true");
}

interface RespelledValue {
  readonly path: readonly string[];
  readonly literal: string;
}

function respelledValues(parsed: UnknownRecord): readonly RespelledValue[] {
  const theme = RENAMED_THEME_IDS.get(parsed.theme);
  const disabled = parsed.disabled_modules;
  return [
    ...(theme === undefined ? [] : [{ path: ["theme"], literal: JSON.stringify(theme) }]),
    ...(Array.isArray(disabled) && disabled.every((id) => typeof id === "string") && disabled.includes("benchmark")
      ? [{ path: ["disabled_modules"], literal: `[${[...new Set(disabled.map((id) => JSON.stringify(id === "benchmark" ? "development" : id)))].join(", ")}]` }] : []),
    ...(isRecord(parsed.auth) && isRecord(parsed.auth.project_profiles) ? Object.entries(parsed.auth.project_profiles) : []).flatMap(([projectRoot, bound]) =>
      typeof bound !== "string" || authProfileId(bound) === bound ? [] : [{ path: ["auth", "project_profiles", projectRoot], literal: JSON.stringify(authProfileId(bound)) }]),
    ...tables(parsed.profiles).flatMap(([profileId, profile]) => tables(profile.providers).flatMap(([providerId, settings]) =>
      Object.entries(settings).flatMap(([key, value]) => value === false ? [{ path: ["profiles", profileId, "providers", providerId, key], literal: "0" }] : []))),
  ];
}

/** Names each profile table, and each one of a module section, by the profile's id. */
function withProfileIds(source: string): string {
  const parsed = parseTable(source) ?? {};
  const sections = [{ path: ["profiles"], profiles: parsed.profiles }, ...Array.from(profileModuleSectionKeys(), (key) => {
    const section = parsed[key];
    return { path: [key, "profiles"], profiles: isRecord(section) ? section.profiles : undefined };
  })];
  return sections.reduce((text, { path, profiles }) => isRecord(profiles) ? renameProfileTables(text, path, Object.keys(profiles)) : text, source);
}

/** Gives each profile table of `names` under `path` the profile's id as its name. A table that already has that name keeps
 *  it, and the other spelling goes. */
function renameProfileTables(source: string, path: readonly string[], names: readonly string[]): string {
  const named = new Set(names);
  return names.reduce((text, name) => {
    const id = authProfileId(name);
    if (id === name) return text;
    if (named.has(id)) return removeSemanticSubtree(text, [...path, name]);
    named.add(id);
    return renameSemanticTable(text, [...path, name], quoteTomlKey(id));
  }, source);
}

function tables(value: unknown): ReadonlyArray<readonly [string, UnknownRecord]> {
  return isRecord(value) ? Object.entries(value).flatMap(([key, table]) => isRecord(table) ? [[key, table] as const] : []) : [];
}

/** What a reader uses when it could not take ownership for the conversion: the text with its current values. Undefined
 *  when the file states an account setting that did not move, which refuses the read. */
export function readUnconverted(source: string, error: unknown): string | undefined {
  const parsed = parseTable(source);
  if (parsed === undefined || retiredAccountSettings(parsed).length > 0) return undefined;
  reportUnconverted(source, error);
  return withCurrentValues(source);
}

// Every read tries the conversion again, so one unwritable file would repeat the warning at each of them.
let reportedUnconverted: string | undefined;

function reportUnconverted(source: string, error: unknown): void {
  const identity = new Bun.CryptoHasher("sha256").update(source).digest("hex");
  if (reportedUnconverted === identity) return;
  reportedUnconverted = identity;
  log.warn("flywheel.toml states a setting in the spelling of an earlier release, and Flywheel could not rewrite the file. Flywheel reads the current spelling and tries again at the next read.", {
    code: "config-values-unconverted",
    error: errorMessage(error),
  });
}

const RETIRED_AUTO_DELETE_KEY = "auto_delete_session_days";

/** `source` without the retired account-wide `auto_delete_session_days`,
 *  which made the sweep of every project delete. Every project is then off
 *  until the person turns it on in that project (PI-INTERACTION-065); no
 *  project value is written. The decoder ignores the key until it is gone, so
 *  no reader acts on it meanwhile. Only the root assignment goes: a key of the
 *  same name in another table stays. `days` is what the removed value turned
 *  on, 0 for a value that turned nothing on. Undefined when `source` states no
 *  such key or does not parse. Compatibility: last written by v0.1.5. */
export function withoutAccountAutoDelete(source: string): { readonly days: number; readonly text: string } | undefined {
  const parsed = parseTable(source);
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
