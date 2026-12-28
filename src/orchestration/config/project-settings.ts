/** The settings of one project, as the two files that can hold them spell them (ARCH-RUNTIME-086).
 *
 *  A project with a `settingsDir` has a `settings.toml` of its own. That file names no project, because its
 *  directory belongs to one, so the project keeps its settings when its folder gets another path. The settings of
 *  every other project are in the account's `flywheel.toml`, in tables that name its root, where v0.1.7 reads them.
 *
 *  The decoded config has one shape for both: the tables under the root. Only this module knows both spellings. */

import { isRecord, type UnknownRecord } from "../../infra/guards/record.js";
import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js";
import { installedConfigSections } from "./schema/config-section.js";

/** The project whose settings a config holds beside those of the account. */
export type SettingsProject = Pick<StartupDirectories, "projectRoot" | "settingsDir">;

/** Which file holds a setting: the account's `flywheel.toml`, or the project's `settings.toml`. */
export type SettingsFile = "account" | "project";

/** The key of the project's auth profile in its own file. */
export const AUTH_PROFILE_KEY = "auth_profile";

const projectKeyedSections = (): readonly string[] => installedConfigSections().flatMap(({ key, projectKeyed }) => projectKeyed === true ? [key] : []);

/** The path in the account's file of the setting that the file of the project at `projectRoot` states at `own`. */
export function accountPath(projectRoot: string, own: readonly string[]): readonly string[] {
  const [key = "", ...rest] = own;
  if (key === AUTH_PROFILE_KEY) return ["auth", "project_profiles", projectRoot, ...rest];
  return projectKeyedSections().includes(key) ? [key, "projects", projectRoot, ...rest] : ["projects", projectRoot, ...own];
}

/** Every path of the account's file that holds settings of the project at `projectRoot`. */
export function accountTables(projectRoot: string): readonly (readonly string[])[] {
  return [["projects", projectRoot], ...[AUTH_PROFILE_KEY, ...projectKeyedSections()].map((key) => accountPath(projectRoot, [key]))];
}

export interface SettingsPlace {
  readonly file: SettingsFile;
  /** The path in that file of the setting that a project's own file states at `own`. */
  readonly path: (own: readonly string[]) => readonly string[];
}

const asWritten = (own: readonly string[]): readonly string[] => own;

/** Where the settings of the project at `projectRoot` are, for a config that holds those of `project`. Without a root,
 *  the account's own settings. A project other than `project` always has the tables, because this config does not know
 *  whether that project has a file. */
export function settingsPlace(project: SettingsProject | undefined, projectRoot: string | undefined): SettingsPlace {
  if (projectRoot === undefined) return { file: "account", path: asWritten };
  return project?.settingsDir !== undefined && project.projectRoot === projectRoot
    ? { file: "project", path: asWritten }
    : { file: "account", path: (own) => accountPath(projectRoot, own) };
}

/** What the project's own file states, in the spelling of the account's file. */
export function settingsUnderRoot(projectRoot: string, own: UnknownRecord): UnknownRecord {
  return Object.entries(own).reduce<UnknownRecord>((config, [key, value]) => withValueAt(config, accountPath(projectRoot, [key]), value), {});
}

/** `config` with the settings that `source` holds for the project at `projectRoot` in the place of its own. Both have
 *  the spelling of the account's file, and neither changes. */
export function withProjectSettings(config: UnknownRecord, source: UnknownRecord, projectRoot: string): UnknownRecord {
  return accountTables(projectRoot).reduce((next, path) => withValueAt(next, path, valueAt(source, path)), config);
}

export function valueAt(config: UnknownRecord, path: readonly string[]) {
  return path.reduce<unknown>((node, key) => isRecord(node) && Object.hasOwn(node, key) ? node[key] : undefined, config);
}

/** `undefined` removes the value. A value where a table must be stays, so that the decoder reports it. */
function withValueAt(config: UnknownRecord, path: readonly string[], value: unknown): UnknownRecord {
  const [key, ...rest] = path;
  if (key === undefined) return config;
  const { [key]: current, ...others } = config;
  if (rest.length === 0) return value === undefined ? others : { ...others, [key]: value };
  if (current === undefined ? value === undefined : !isRecord(current)) return config;
  return { ...config, [key]: withValueAt(isRecord(current) ? current : {}, rest, value) };
}
