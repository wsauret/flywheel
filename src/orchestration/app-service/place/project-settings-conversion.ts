/** Moves the settings of one project from the account's `flywheel.toml` to the project's own `settings.toml`
 *  (ARCH-RUNTIME-086), which the opening of a project asks for when the person keeps project data in the Flywheel folder. */

import { dirname } from "node:path";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { isRecord, type UnknownRecord } from "../../../infra/guards/record.js";
import { configurationReferenceFile, projectSettingsFile } from "../../../infra/platform/files/paths.js";
import type { ProjectEntryDir } from "../../../infra/platform/files/project-state-directory.js";
import { removeSemanticSubtree, tomlValueLiteral, upsertSemanticAssignment } from "../../config/config-assignment.js";
import { configFilePath, readConfigAt, withConfigOwnershipBlocking, type ConfigFileLocation, type ConfigReadResult } from "../../config/config-file.js";
import { parseConfigText } from "../../config/loader.js";
import { accountTables, AUTH_PROFILE_KEY, valueAt } from "../../config/project-settings.js";
import { withCurrentValues } from "../../config/conversion/retired-config-tables.js";

const log = Log.create({ service: "config" });

/** Moves what the account's file states for the project, under its root and under each earlier root of `formerRoots`,
 *  to the project's own file. When several roots state one setting, the current root wins, then the later of the
 *  earlier ones; an MCP server counts as one setting. A value that the account's file states replaces the one in the
 *  project's file, because a finished move leaves none behind, so it is newer or the same. Afterwards the project's
 *  file exists, also when nothing was stated.
 *
 *  A call that finds nothing to move changes nothing and takes no lock. The project's file is on the disk before the
 *  account's file loses the values, so a cut between the two writes loses nothing, and the next call finishes.
 *
 *  Throws, with both files unchanged, when the account's file cannot be read or is not valid TOML, or when there is
 *  something to move and the project's file is so. Throws with the values still in the account's file when the project's
 *  file could not be proven to be on the disk.
 *  Compatibility: last written by v0.1.7. */
export function convertProjectSettings(account: ConfigFileLocation, project: { readonly projectRoot: string; readonly settingsDir: ProjectEntryDir }, formerRoots: readonly string[]): void {
  const own: ConfigFileLocation = { configPath: projectSettingsFile(project.settingsDir) };
  const tableOf = tableReader(dirname(configFilePath(account)));
  const roots = [...formerRoots.filter((root) => root !== project.projectRoot), project.projectRoot];
  const tables = roots.flatMap(accountTables);
  const isStated = (config: UnknownRecord): boolean => tables.some((path) => valueAt(config, path) !== undefined);

  const observed = readConfigAt(account);
  // On Windows a replacement in progress reads as missing, so only a file that is there answers without the lock.
  if (readConfigAt(own).kind !== "missing" && observed.kind === "text" && !isStated(tableOf(account, observed).config)) return;

  withConfigOwnershipBlocking(own, (ownFile) => {
    withConfigOwnershipBlocking(account, (accountFile) => {
      const stated = tableOf(account, accountFile.read());
      const read = ownFile.read();
      const moves = isStated(stated.config);
      if (!moves && read.kind !== "missing") return;
      const settings = roots.flatMap((root) => settingsOf(stated.config, root));
      const current = moves ? tableOf(own, read).text : "";
      const next = settings.reduce((text, [path, value]) => upsertSemanticAssignment(text, path, tomlValueLiteral(value)), current);
      if (read.kind === "missing" || next !== current) {
        const unconfirmed = ownFile.write(next);
        if (unconfirmed !== undefined) throw new Error(`The project's settings were written to ${configFilePath(own)}, but it is not certain that the disk holds them: ${errorMessage(unconfirmed)}`, { cause: unconfirmed });
      }
      if (moves) accountFile.write(tables.reduce(removeSemanticSubtree, stated.text));
      log.info("The project has a settings file of its own.", { moved: settings.length });
    });
  });
}

/** Throws, in words that name the file, while `dropProjectSettings` and `convertProjectSettings` could not read the
 *  account's file. Asked before a step that cannot be taken back. */
export function requireReadableSettings(account: ConfigFileLocation): void {
  tableReader(dirname(configFilePath(account)))(account, readConfigAt(account));
}

/** Removes what the account's file states for the project at `projectRoot`, which ended. Throws, with the file
 *  unchanged, when it cannot be read or is not valid TOML. */
export function dropProjectSettings(account: ConfigFileLocation, projectRoot: string): void {
  const tableOf = tableReader(dirname(configFilePath(account)));
  const tables = accountTables(projectRoot);
  const isStated = (config: UnknownRecord): boolean => tables.some((path) => valueAt(config, path) !== undefined);
  const observed = readConfigAt(account);
  if (observed.kind === "missing" || (observed.kind === "text" && !isStated(tableOf(account, observed).config))) return;
  withConfigOwnershipBlocking(account, (file) => {
    const { text, config } = tableOf(account, file.read());
    if (isStated(config)) file.write(tables.reduce(removeSemanticSubtree, text));
  });
}

/** Reads a file as its text with current spellings and what that text states. A missing file is an empty one. */
function tableReader(userDataRoot: string) {
  return (location: ConfigFileLocation, read: ConfigReadResult) => {
    const path = configFilePath(location);
    if (read.kind === "failure") throw new Error(`Cannot read ${path}`);
    const text = read.kind === "text" ? withCurrentValues(read.text) : "";
    return { text, config: parseConfigText(text, configurationReferenceFile(userDataRoot), path) };
  };
}

type StatedSetting = readonly [path: readonly string[], value: unknown];

/** The settings under `root`, each at its path in a project's own file. An entry of a module's table, such as one MCP
 *  server, is one setting. */
function settingsOf(config: UnknownRecord, root: string): readonly StatedSetting[] {
  return accountTables(root).flatMap((table) => {
    const value = valueAt(config, table);
    if (value === undefined) return [];
    const [section = ""] = table;
    if (section === "projects") return members([], value);
    if (!isRecord(value)) return [[[section === "auth" ? AUTH_PROFILE_KEY : section], value] as const];
    return members([section], value).flatMap(([path, member]) => isRecord(member) ? members(path, member) : [[path, member] as const]);
  });
}

function members(path: readonly string[], table: unknown): readonly StatedSetting[] {
  return isRecord(table) ? Object.entries(table).map(([key, value]) => [[...path, key], value] as const) : [];
}
