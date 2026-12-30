import type { GitDirectoryView, GitView } from "./git-protocol-types.js"

interface HeldGitDirectory extends GitDirectoryView {
  /** True while the newest view leaves the directory out, so this is what an earlier view said. */
  readonly updating?: boolean
}

/** The Git state of each directory as a client last read it. */
export interface HeldGitView {
  readonly directories: { readonly [directory: string]: HeldGitDirectory }
}

/** Puts `next` in the place of `last`. A directory that `next` leaves out is not watched yet, as after a restart of the
 *  service, so it keeps what was read before, marked. One that is there without a branch has none. */
export function holdGitDirectories(last: HeldGitView, next: GitView): HeldGitView {
  const kept = Object.entries(last.directories).map(([path, directory]) => [path, { ...directory, updating: true }] as const)
  return { directories: { ...Object.fromEntries(kept), ...next.directories } }
}

/** Whether the branch of `directory` is the last known one, which the service has not read again. */
export function branchUpdating(git: HeldGitView, directory: string | undefined): boolean {
  return directory !== undefined && git.directories[directory]?.updating === true
}
