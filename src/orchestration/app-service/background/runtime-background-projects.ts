/** The lifetimes of the work that the runtime background Worker serves: one
 *  open project per data folder until its release, and the operations that a project or
 *  the Worker itself accepted, which its close joins before it disposes. */

import type { ProjectFolders } from "../../../infra/platform/files/directory-authorities.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"

interface RuntimeBackgroundProjectMap<Project> {
  get(folders: ProjectFolders): Project
  release(stateDir: ProjectStateDir): Promise<void>
  dispose(): Promise<void>
}

/** Admits the operations of `owner`, a project's reads or the Worker's own
 *  jobs, until its close. Close cancels what the owner can cancel, waits for
 *  every operation it admitted, then disposes the owner; an operation that
 *  arrives after close starts rejects. */
export function createRuntimeBackgroundOperations(owner: "project" | "Worker") {
  const active = new Set<Promise<unknown>>()
  let closing: Promise<void> | undefined
  return {
    run<A>(start: () => Promise<A>): Promise<A> {
      if (closing) return Promise.reject(new Error(`Runtime background ${owner} is closing`))
      const operation = Promise.resolve().then(start)
      active.add(operation)
      void operation.finally(() => active.delete(operation)).catch(() => {})
      return operation
    },
    close(cancel: () => void, dispose: () => Promise<void>): Promise<void> {
      closing ??= (async () => {
        cancel()
        await Promise.allSettled(active)
        await dispose()
      })()
      return closing
    },
  }
}

/** Opens one project per data folder on its first read. The path of a project
 *  does not identify it: another repository can take the folder of a project
 *  that is still open. A release closes the project, and a later read opens it
 *  again; disposal closes every project, joins a release in progress, and
 *  refuses every later read. */
export function createRuntimeBackgroundProjectMap<Project extends { close(): Promise<void> }>(
  createProject: (folders: ProjectFolders) => Project,
): RuntimeBackgroundProjectMap<Project> {
  const projects = new Map<ProjectStateDir, Project>()
  const releases = new Map<ProjectStateDir, { project: Project; promise: Promise<void> }>()
  let disposal: Promise<void> | undefined
  const closeProject = (stateDir: ProjectStateDir, project: Project): Promise<void> => {
    const existing = releases.get(stateDir)
    if (existing?.project === project) return existing.promise
    const promise = project.close().finally(() => {
      if (projects.get(stateDir) === project) projects.delete(stateDir)
      if (releases.get(stateDir)?.project === project) releases.delete(stateDir)
    })
    releases.set(stateDir, { project, promise })
    return promise
  }
  return {
    get(folders) {
      const { stateDir } = folders
      if (disposal) throw new Error("Runtime background Worker is shutting down")
      let project = projects.get(stateDir)
      if (!project) {
        project = createProject(folders)
        projects.set(stateDir, project)
      }
      return project
    },
    async release(stateDir) {
      const project = projects.get(stateDir)
      if (!project) return
      await closeProject(stateDir, project)
    },
    async dispose() {
      disposal ??= (async () => {
        await Promise.all([...projects].map(([stateDir, project]) => closeProject(stateDir, project)))
      })()
      await disposal
    },
  }
}
