import { fileIdentity, type RecordedProject } from "../../../../infra/projects/project-records.js"
import type { AccountProjectRegistry } from "../../../app-service/account/account-project-registry.js"

/** The two names of a project: the folder where it is now, and the `address.name` of its record, under which the account
 *  keeps its choice, its image, and its setup (ARCH-DIRECTORIES-031). */
export interface ProjectNames {
  /** The name of the project that the folder at `projectRoot` is, also when its record still has an earlier path. A folder
   *  of no record has its path as its name, which its first open then records.
   *  @throws {Error} For a folder of no record whose path is the name of another project, because only its first open gives
   *  it a name of its own. */
  nameOf(projectRoot: string): string
  /** Undefined while the folder is gone, whose path can be another project's now. */
  rootOf(addressName: string): string | undefined
}

/** Answers from the records that the registry holds in memory. A call looks at the disk for one folder only, so it costs
 *  the same with any number of projects. */
export function createProjectNames(registry: Pick<AccountProjectRegistry, "ids" | "entry" | "find" | "open">): ProjectNames {
  const recorded = (holds: (project: RecordedProject) => boolean): RecordedProject | undefined => {
    for (const id of registry.ids()) {
      const project = registry.entry(id)
      if (holds(project)) return project
    }
    return undefined
  }

  const projectAt = (projectRoot: string): RecordedProject | undefined => {
    const identity = fileIdentity(projectRoot)
    if (identity === undefined) return undefined
    // Without a birth time the number says nothing, because the file system gives it to another folder later.
    const own = recorded(({ folder }) => folder.birth !== "0" && `${folder.number} ${folder.birth}` === identity)
    // The open decides which project the folder is. It makes no entry for one that a record knows.
    if (own !== undefined) return own.root === projectRoot && own.displaced === undefined ? own : registry.open(projectRoot)
    const there = recorded(({ root, displaced }) => root === projectRoot && displaced === undefined)
    const found = there && registry.find(there.id)
    return found?.folderGone === false && found.project.root === projectRoot ? found.project : undefined
  }

  const named = (addressName: string): RecordedProject | undefined => recorded(({ address }) => address.name === addressName)

  return {
    nameOf(projectRoot) {
      const project = projectAt(projectRoot)
      if (project !== undefined) return project.address.name
      if (named(projectRoot) !== undefined) throw new Error(`Another project was at ${projectRoot} before, and Flywheel does not know the folder that is there now. Open Flywheel in this folder once, then try again.`)
      return projectRoot
    },
    rootOf(addressName) {
      const project = named(addressName)
      // A project can be set up before its first open. Its path is its name then, unless another project moved there.
      if (project === undefined) return projectAt(addressName) === undefined ? addressName : undefined
      const found = registry.find(project.id)
      return found === undefined || found.folderGone ? undefined : found.project.root
    },
  }
}
