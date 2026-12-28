/** The one owner of the two places that the data of a project can have
 *  (ARCH-DIRECTORIES-003): the project's own folder, and the project's entry in
 *  the account data root. `project-place.ts` in `src/infra/projects/` answers
 *  which of them holds it. Every other module receives the data folder as a
 *  value and never joins a path to a project root itself; `bun run
 *  check:boundaries` refuses that. */

import { basename, dirname, isAbsolute, join } from "node:path";
import { openContainedDirectory, openExistingContainedDirectory } from "./descriptor-directory.js";
import type { ContainedDirectory, ContainedDirectoryOptions } from "./descriptor-directory/descriptor-directory-contract.js";
import { directoryComponents, type ContainedFileLocation } from "./write-file-under.js";

/** Name of the directory Flywheel keeps its state in, under both an account
 *  home and a project root. */
export const FLYWHEEL_DIR_NAME = ".flywheel";

/** Holds one entry for each project, below the account data root. */
export const PROJECTS_DIR = "projects";

declare const projectState: unique symbol;
declare const projectEntry: unique symbol;

/** The data folder of a project: its store, sessions, logs, memory, skills,
 *  agents, prompts, and workflows. The type is distinct from every other path,
 *  so the compiler refuses a project root in its place. */
export type ProjectStateDir = string & { readonly [projectState]: true };

/** The folder of one project in the account data root. It holds the project's
 *  record, and its data once the data is there. */
export type ProjectEntryDir = string & { readonly [projectEntry]: true };

/** The folder with the settings of one project: its entry, or the data folder
 *  that a headless run named for itself (PI-AGENT-210). */
export type ProjectSettingsDir = ProjectEntryDir | ProjectStateDir;

/** The data folder that the project at `projectRoot` has in its own folder,
 *  where every release up to v0.1.7 keeps the data. It only names the folder,
 *  which need not exist, and the data can be in the project's entry instead
 *  (`projectFolders`). */
export function projectStateDir(projectRoot: string): ProjectStateDir {
  // SAFETY: the brand is a compile-time marker with no runtime value, and this module is the one place that makes a data folder's path.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: this module alone makes the branded path
  return join(projectRoot, FLYWHEEL_DIR_NAME) as ProjectStateDir;
}

/** The entry `name` of the account at `userDataRoot`. It only names the folder. */
export function projectEntryDir(userDataRoot: string, name: string): ProjectEntryDir {
  // SAFETY: the brand is a compile-time marker with no runtime value, and this function is the one place that makes an entry's path.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: this module alone makes the branded path
  return join(userDataRoot, PROJECTS_DIR, name) as ProjectEntryDir;
}

/** The data folder of a project whose data is in its entry: the entry itself. */
export function stateInEntry(entryDir: ProjectEntryDir): ProjectStateDir {
  const folder: string = entryDir;
  // SAFETY: the entry is a data folder's path, and the brand has no runtime value.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: this module alone makes the branded path
  return folder as ProjectStateDir;
}

/** Names the data folder of one run (`--project-data`, PI-AGENT-210). */
export const PROJECT_DATA_ENV = "FLYWHEEL_PROJECT_DATA";

/** Whether a value that crossed a process boundary as JSON can name a data
 *  folder. A headless run can name any folder, so the name proves nothing. */
export function isProjectStateDir(value: unknown): value is ProjectStateDir {
  return typeof value === "string" && isAbsolute(value);
}

/** Whether a value that crossed a process boundary as JSON can name the folder
 *  with a project's settings, for the same reason. */
export function isProjectSettingsDir(value: unknown): value is ProjectSettingsDir {
  return isProjectStateDir(value);
}

/** The entry at the POSIX path `relativePath` of a data folder, for a contained
 *  operation. The walk starts above the data folder: it refuses a link at the
 *  data folder's own name, and a write creates the folder where it is absent. */
export function stateDirLocation(stateDir: ProjectStateDir, relativePath: string): ContainedFileLocation {
  return { baseDir: dirname(stateDir), relativePath: `${basename(stateDir)}/${relativePath}` };
}

// Start above the data folder so both walks refuse a link at its own name.
function stateDirectoryComponents(stateDir: ProjectStateDir, relativeDir: string): readonly string[] {
  return [basename(stateDir), ...directoryComponents(relativeDir)];
}

/** Hold the data folder, or the directory at the POSIX path `relativeDir` below
 *  it, creating what is absent. Refuses a link at the data folder and below it. */
export function openStateDirectory(stateDir: ProjectStateDir, relativeDir = ".", options?: ContainedDirectoryOptions): ContainedDirectory {
  return openContainedDirectory(dirname(stateDir), stateDirectoryComponents(stateDir, relativeDir), options);
}

/** `openStateDirectory` for a directory that is already there; undefined where it is absent. */
export function openExistingStateDirectory(stateDir: ProjectStateDir, relativeDir = ".", options?: ContainedDirectoryOptions): ContainedDirectory | undefined {
  return openExistingContainedDirectory(dirname(stateDir), stateDirectoryComponents(stateDir, relativeDir), options);
}
