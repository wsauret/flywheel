import { fileIdentity } from "../../../../infra/projects/project-records.js"
import { folderMove, foldersWithoutRecord, type NamedFolders } from "../../../workspace-state/fact-folders.js"

/** An unavailable folder can never authorize a later credential read. */
export function servedFolderIdentity(root: string): string | null {
  try { return fileIdentity(root) ?? null } catch { return null }
}

/** Names a directory of a project so that the name stays when the folder of the project or its data gets another place: by
 *  the path that the directory has below the project's `address.name`, with the data folder in the project's own folder. For
 *  a project that never moved, the name is the path. A directory outside the project keeps its path as its name.
 *
 *  Each name leads back to its own directory. So a directory that is where the project or its data was before, such as a
 *  linked worktree at the project's first path, gets a name that no other directory has. */
export interface DirectoryNames {
  nameOf(directory: string): string
  directoryOf(name: string): string
}

/** Starts the name of a directory whose path is the name of another one. No absolute path starts with it. */
const PLACED_AT = "at:"

export function createDirectoryNames(now: NamedFolders, addressName: string): DirectoryNames {
  const first = foldersWithoutRecord(addressName)
  const [named, placed] = [folderMove(now, first), folderMove(first, now)]
  const directoryOf = (name: string): string => name.startsWith(PLACED_AT) ? name.slice(PLACED_AT.length) : placed(name) ?? name
  return {
    directoryOf,
    nameOf(directory) {
      const name = named(directory) ?? directory
      return directoryOf(name) === directory ? name : `${PLACED_AT}${directory}`
    },
  }
}
