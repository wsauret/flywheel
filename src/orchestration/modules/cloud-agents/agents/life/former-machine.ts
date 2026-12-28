/** A machine that started before its project moved (ARCH-DIRECTORIES-029). It has the former paths of the project, so its
 *  commands go on and its files land, but no call runs there. */

import { isProjectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import type { MachineFolders } from "./agent-state.js"
import type { MachineProject } from "./machine-launch.js"

/** How long such a machine waits for the session of a command that runs there, because a child continues only after its
 *  parent. The recovery of a child can fail, and then nobody could stop its command. */
const CHILD_RETURNS_MS = 60_000

/** The project with the paths that the machine has.
 *  @throws {Error} For a data folder without an absolute path. */
export function projectAt(project: MachineProject, { workTree, stateDir }: MachineFolders): MachineProject {
  if (!isProjectStateDir(stateDir)) throw new Error(`The data folder of the cloud machine has no absolute path: ${stateDir}`)
  return { ...project, projectRoot: workTree, stateDir }
}

/** The commands for which the machine stays, `ageMs` after this runtime found it. `running`: the commands of each session,
 *  and `isBack` says whether the session continues in this runtime. */
export const stayingFor = (running: ReadonlyMap<string, readonly string[]>, isBack: (sessionId: string) => boolean, ageMs: number): readonly string[] =>
  [...running].flatMap(([sessionId, commands]) => ageMs < CHILD_RETURNS_MS || isBack(sessionId) ? commands : [])

/** What an agent reads for a call that comes while commands run there. */
export const formerCommandsText = (commands: readonly string[]): string => [
  "[The project moved to another folder, and your call did nothing. These commands of yours or of a subagent still run on a cloud machine that has the former paths:",
  ...commands.map((command) => `- ${command}`),
  "Wait until they end, or stop them. Your next call then gets a machine with the new paths and all your files.]",
].join("\n")

/** What an agent reads for a call that found that the files there did not come to this computer. */
export const formerFilesText = (reason: string): string =>
  `[The project moved to another folder, and your call did nothing. Your files are on a cloud machine with the former paths. It keeps them, because they could not be brought here: ${reason} Make the call again.]`
