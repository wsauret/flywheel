import { lstatSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { Log } from "../../../infra/diagnostics/log.js"
import { errnoCode } from "../../../infra/platform/files/system-error.js"
import { containingRepositoryRoot } from "../../../infra/platform/files/directory-authorities.js"
import { projectEntryDir } from "../../../infra/platform/files/project-state-directory.js"
import { latestProjectUse, projectListings } from "../../../infra/projects/project-listing.js"
import { projectFolders } from "../../../infra/projects/project-place.js"
import { fileIdentity, locateProject, projectLookup, recordedProjects, type RecordedProject } from "../../../infra/projects/project-records.js"
import type { DiscoveredProject, ProjectDiscoveryRequest } from "../../../protocol/rpc/runtime-protocol-schemas.js"
import { projectHolder } from "../runtime/project-serving-lane.js"

const log = Log.create({ service: "project-discovery" })

/** Reads the registry and its immediate neighbors in the background Worker.
 * Unlike a registry open, locating a rename here must not record it. */
export function discoverProjects({ home, userDataRoot, folder }: ProjectDiscoveryRequest): readonly DiscoveredProject[] {
  if (folder !== undefined) return choicesAt(userDataRoot, home, folder)

  const records = recordedProjects(userDataRoot)
  const roots = new Set<string>()
  const parents = new Set<string>()
  const rows: DiscoveredProject[] = []
  for (const record of records) {
    const found = locateProject(record, records)
    rows.push(registered(userDataRoot, found ?? record, found !== undefined))
    if (found && found.root !== home) {
      roots.add(found.root)
      parents.add(dirname(found.root))
    }
  }
  // Suggestions are optional. A parent may allow traversal but not listing.
  let count = 0
  let code: string | undefined
  function inspect<T>(read: () => T): T | undefined {
    try {
      return read()
    } catch (error) {
      const failure = errnoCode(error)
      if (!failure) throw error
      count++
      code ??= failure
      return undefined
    }
  }
  for (const parent of parents) {
    const entries = inspect(() => readdirSync(parent, { withFileTypes: true }))
    for (const item of entries ?? []) {
      if (item.name.startsWith(".") || !item.isDirectory()) continue
      const root = join(parent, item.name)
      if (roots.has(root) || root === home || root === userDataRoot) continue
      const suggestion = inspect(() => gitFolder(root, item.name))
      if (suggestion) rows.push(suggestion)
    }
  }
  if (count) log.info("skipped inaccessible project suggestions", { count, code })
  return rows
}

function gitFolder(root: string, name: string): DiscoveredProject | undefined {
  const git = join(root, ".git")
  // A linked worktree or a submodule points elsewhere with a file.
  if (!lstatSync(git, { throwIfNoEntry: false })?.isDirectory()) return undefined
  const identity = fileIdentity(root)
  if (!identity) return undefined
  const lastActiveAt = statSync(join(git, "logs", "HEAD"), { throwIfNoEntry: false })?.mtimeMs ?? statSync(root).mtimeMs
  return { root, name, identity, lastActiveAt }
}

function registered(userDataRoot: string, project: RecordedProject, present: boolean): DiscoveredProject {
  const { id, root, label } = project
  const lastActiveAt = latestProjectUse(projectListings(userDataRoot, project, false))
    ?? statSync(projectEntryDir(userDataRoot, id), { throwIfNoEntry: false })?.mtimeMs
  const identity = present ? fileIdentity(root) : undefined
  const heldBy = present ? projectHolder(projectFolders(userDataRoot, project).stateDir) : undefined
  return {
    project: id, root, name: label,
    ...(identity === undefined ? {} : { identity }),
    ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
    ...(heldBy === undefined ? {} : { heldBy }),
  }
}

/** A typed path can select a known ancestor, but never one above a checkout.
 * Only an unknown repository asks which of two folders to use. */
function choicesAt(userDataRoot: string, home: string, folder: string): readonly DiscoveredProject[] {
  const known = projectLookup(userDataRoot)
  const repository = containingRepositoryRoot(folder)
  for (let root = folder; root !== home; root = dirname(root)) {
    const project = known.projectAt(root)
    if (project) {
      const label = project.label === basename(project.root) ? basename(root) : project.label
      return [registered(userDataRoot, { ...project, root, label }, true)]
    }
    if (root === repository || root === dirname(root)) break
  }
  const choices = repository && repository !== folder && repository !== home ? [repository, folder] : [folder]
  return choices.map((root) => {
    const identity = fileIdentity(root)
    return { root, name: basename(root) || root, ...(identity === undefined ? {} : { identity }) }
  })
}
