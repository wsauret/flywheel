import { mkdirSync } from "node:fs"
import { resolve } from "node:path"

import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { isProjectStateDir, PROJECT_DATA_ENV, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { signNewAccount } from "../../infra/projects/project-records.js"
import { canonicalPathWithMissingTail } from "../../infra/platform/files/canonical-path.js"
import { availabilityAuthorityDbFile } from "../../infra/platform/files/paths.js"
import { hasHeadlessFlag, headlessChatAttaches } from "../headless-args.js"
import type { RootCliAction } from "../root-args.js"
import { readsProjectData } from "../subcommands.js"

type RunCliAction = Extract<RootCliAction, { kind: "run" }>

/** The run cannot use a data folder that it was given. */
export class ProjectDataRefusal extends Error {
  override readonly name = "ProjectDataRefusal"
  constructor(given: string) {
    super(`${given} names the data folder of a headless run that hosts its own session, or of a command that reads stored project data. The terminal, \`flywheel web\`, and every other command use the one place that Flywheel's service has for each project.`)
  }
}

/** The folder that this run was given for the data of its project, by the
 *  option or else by the environment (PI-AGENT-210). It need not exist yet.
 *
 *  The variable names the data of this run alone, so it leaves the
 *  environment here: a Flywheel that an agent of the run starts for another
 *  project must not write into this folder.
 *
 *  A command that touches no project's data, such as a sign-in, works while
 *  the variable is set. One that opens a project through the service would
 *  show other data than the variable names, so it is refused.
 *  @throws {ProjectDataRefusal} When this command cannot use the folder that it was given. */
export async function namedProjectData(action: RunCliAction, { env, cwd, opensProject }: { readonly env: { [name: string]: string | undefined }; readonly cwd: string; readonly opensProject: boolean }): Promise<ProjectStateDir | undefined> {
  const set = env[PROJECT_DATA_ENV]
  Reflect.deleteProperty(env, PROJECT_DATA_ENV)
  const given = action.projectDataOption ?? (set === "" ? undefined : set)
  if (given === undefined) return undefined
  const [first] = action.args
  const reads = first !== undefined && !first.startsWith("-")
    ? await readsProjectData(first, action.args[1])
    : hasHeadlessFlag(action.args) && !headlessChatAttaches(action.args)
  if (reads) {
    const folder = canonicalPathWithMissingTail(resolve(cwd, given))
    if (!isProjectStateDir(folder)) throw new Error(`The data folder ${given} has no absolute path.`)
    return folder
  }
  if (action.projectDataOption !== undefined) throw new ProjectDataRefusal("--project-data")
  if (opensProject) throw new ProjectDataRefusal(PROJECT_DATA_ENV)
  return undefined
}

/** The directories of a headless run that named its data folder, with that
 *  folder made. The run makes no entry for the project and moves nothing. The
 *  account's quota file, which every run shares, is all that says whether an
 *  earlier release ran a project there, so a run that makes that file signs it. */
export async function madeNamedData(directories: StartupDirectories): Promise<StartupDirectories> {
  const { AVAILABILITY_PROTOCOL_VERSION } = await import("../../infra/providers/llm/access/availability-store.js")
  signNewAccount(directories.userDataRoot, availabilityAuthorityDbFile(directories.userDataRoot, AVAILABILITY_PROTOCOL_VERSION))
  mkdirSync(directories.stateDir, { recursive: true, mode: 0o700 })
  return directories
}
