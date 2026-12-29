import { Log } from "../../../../infra/diagnostics/log.js"
import { entryName, ProjectFolderGoneError, projectOfFolder, type ProjectId, type RecordedProject } from "../../../../infra/projects/project-records.js"
import { startRefusalText } from "../../../../protocol/client/copy/start-failure-copy.js"
import { ServeStartupFailure, type ServeStartRefusal } from "../../../../protocol/runtime/serve-handshake.js"
import type { AccountService } from "../account-service.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"

const log = Log.create({ service: "account-connections" })

type Registry = Pick<AccountProjectRegistry, "directories" | "find" | "open">
/** A folder as a client names it, with the project that it has open there. */
export interface FolderOfClient { readonly projectRoot: string; readonly project?: string; readonly explicitOpen?: boolean }

/** Opens the project of the folder that a client names. One that ends while
 *  the open waits is asked for again: the folder is another project then. */
export async function openProjectOfClient<Runtime>(userDataRoot: string, registry: Registry, folder: FolderOfClient, open: (id: ProjectId) => Promise<Runtime>): Promise<{ readonly id: ProjectId; readonly project: Runtime }> {
  const id = projectOfClient(userDataRoot, registry, folder)
  try {
    return { id, project: await open(id) }
  } catch (error) {
    const still = registry.find(id)
    if (still !== undefined) throw error
    return openProjectOfClient(userDataRoot, registry, folder, open)
  }
}

/** The project of the folder that a client names, which gets its entry here
 *  when it has none. */
export function projectOfClient(userDataRoot: string, registry: Registry, folder: FolderOfClient): ProjectId {
  refuseAnotherProject(userDataRoot, registry, folder)
  return registry.open(folder.projectRoot).id
}

/** Resolve a preview only against a project already open. Never wake or hold it. */
export function openProjectForLook<Runtime extends { dispose(): Promise<void> }>(userDataRoot: string, registry: Registry, folder: FolderOfClient, projects: AccountService<Runtime>) {
  const id = projectOfLook(userDataRoot, registry, folder)
  const slot = id === undefined ? undefined : projects.project(id)
  if (id === undefined || slot?.state !== "open") throw new Error("The project is not open")
  return { id, project: slot.runtime }
}

/** The project of the folder that a client only looks at, or undefined for a
 *  folder that has no entry. It gives the folder none. */
export function projectOfLook(userDataRoot: string, registry: Registry, folder: FolderOfClient): ProjectId | undefined {
  return refuseAnotherProject(userDataRoot, registry, folder) ?? projectOfFolder(userDataRoot, folder.projectRoot)?.id
}

/** Answers the project that a client has open and names with its folder, and
 *  refuses a folder that is not that project any more: it got another place,
 *  another project took its path, or a person ended it. While the folder is
 *  only absent, the failure names no refusal, because it can come back. */
function refuseAnotherProject(userDataRoot: string, registry: Registry, { projectRoot, project }: FolderOfClient): ProjectId | undefined {
  if (project === undefined) return undefined
  const id = entryName(project)
  const here = projectOfFolder(userDataRoot, projectRoot)
  if (here?.id !== id) {
    const refusal = refusalOfLeft(registry, id, here)
    log.info("a client asked for a project that is not at that path any more", { projectId: id, from: projectRoot, ...refusal })
    throw new ServeStartupFailure(startRefusalText(refusal), refusal)
  }
  return id
}

/** What became of the project `id`, whose path the project `here` has now, if any. */
function refusalOfLeft(registry: Registry, id: ProjectId, here: RecordedProject | undefined): ServeStartRefusal {
  const recorded = registry.find(id)
  if (recorded === undefined) return { kind: "project-ended", ...(here === undefined ? {} : { joined: here.label }) }
  try {
    return { kind: "project-moved", projectRoot: registry.directories(id).projectRoot }
  } catch (error) {
    if (here !== undefined && error instanceof ProjectFolderGoneError) return { kind: "project-replaced" }
    throw error
  }
}
