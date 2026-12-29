import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { projectLastAttachedAt } from "../../../../infra/projects/project-listing.js"
import { type AccountDirectories, directoryExists } from "../../../../infra/platform/files/directory-authorities.js"
import { fileIdentity, locateProject, recordedProjects, type ProjectId } from "../../../../infra/projects/project-records.js"
import { formerListTaken, newsOfFormerProjects, readFormerProjects } from "../former-projects.js"

export interface KnownProject {
  /** The entry follows a rename. Before the former list is taken, only the folder identifies an unrecorded project. */
  readonly id?: ProjectId
  readonly formerFolder?: string
  readonly root: string
  readonly label: string
}

interface ListedProject extends KnownProject {
  readonly lastAttachedAt: number
  /** What the project's addresses follow from (`ProjectAddress.name`). */
  readonly addressName: string
}

/** The known projects of the account whose folder is there, the last used one
 *  first, for a process that serves nothing. It writes nothing, and names a
 *  renamed folder where it is now. Projects that only an earlier release listed
 *  are among them until a service of this release gave them their entries.
 *  Throws when that list cannot be read. */
export function listedProjects(userDataRoot: string, lane: ServeLane = "installed"): readonly ListedProject[] {
  const recorded = recordedProjects(userDataRoot)
  const news = formerListTaken(userDataRoot) ? [] : newsOfFormerProjects(readFormerProjects(userDataRoot), recorded)
  const taken = new Map(news.flatMap(({ recorded: known, change }) => known === undefined ? [] : [[known.id, { ...known, ...change }]]))
  return [
    ...recorded.flatMap((project) => {
      const lastAttachedAt = projectLastAttachedAt(userDataRoot, taken.get(project.id) ?? project, lane)
      const there = lastAttachedAt === undefined ? undefined : locateProject(project, recorded)
      return lastAttachedAt === undefined || there === undefined ? [] : [{ id: project.id, root: there.root, label: there.label, lastAttachedAt, addressName: there.address.name }]
    }),
    ...news.flatMap(({ former: { root, label, lastAttachedAt }, recorded: known }) => {
      const formerFolder = known === undefined && directoryExists(root) ? fileIdentity(root) : undefined
      return formerFolder === undefined ? [] : [{ root, label, lastAttachedAt, addressName: root, formerFolder }]
    }),
  ].sort((left, right) => right.lastAttachedAt - left.lastAttachedAt)
}

/** `listedProjects` without the account home, which is no project to offer,
 *  also when an exact selection opened it as one once (PI-INTERACTION-069). */
export function knownProjects({ userDataRoot, accountHome }: AccountDirectories, lane: ServeLane = "installed"): readonly KnownProject[] {
  return listedProjects(userDataRoot, lane).filter(({ root }) => root !== accountHome)
}
