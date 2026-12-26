import { lstatSync, readdirSync, rmdirSync } from "node:fs"
import { join, sep } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { ContainedFileMetadata } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { FileEditAuthority, FileEditOperationOptions, FileEditPublication, FileEditPublicationOutcome, PlannedFileEdit } from "./file-edit-operation.js"
import type { ExpectedFileState } from "./file-state.js"
import { RetainedFileEditAuthority } from "./retained-file-edit-host.js"

/** One entry that work in a separate copy of the project added, changed, or deleted, with the state in which it
 *  expects the real entry. A mutating shell command and a cloud machine landing both publish these (ARCH-TOOLS-012). */
export interface ProjectChange {
  /** Relative to the root that the changes publish into. */
  readonly path: string
  /** The new bytes, which for a link are its target text. Undefined deletes the entry. */
  readonly after: Uint8Array | undefined
  readonly expected: ExpectedFileState
  /** POSIX permission bits of a file that the work created; an existing file keeps its own. */
  readonly mode?: number | undefined
  /** The kind of entry that the bytes become, for work that carries it. A file gets or loses the executable mark and
   *  keeps its other permission bits. Without it, the bytes become a regular file, and a link refuses the change. */
  readonly entry?: "file" | "executable" | "link"
}

/** The most files one publication admits. Each admitted file retains its parent directory's descriptor until its
 *  publication settles, and Darwin's posix_spawn refuses every launch while this process holds a descriptor numbered
 *  at or above OPEN_MAX (10240). A command such as a package install writes tens of thousands of files, so landing
 *  them in one publication stopped every process launch of the executor until the landing ended. */
export const PUBLICATION_WINDOW = 256

/** A publication that stopped at one file for another cause than an interrupt. */
export type StoppedPublication = Exclude<FileEditPublicationOutcome, { readonly status: "completed" } | { readonly reason: "cancelled" }>

/** The publisher stops at the first item it cannot settle, and states what became of it. */
export function describeStop(outcome: StoppedPublication): string {
  const path = outcome.current.plan.admitted.path
  if (outcome.status === "not_applied") return `${path} was not applied: ${errorMessage(outcome.error)}`
  return outcome.publication === "unknown" ? `${path} may have changed: ${errorMessage(outcome.error)}` : `${path} was applied, but ${outcome.settlement === "pending" ? "it is not durably recorded" : "its result could not be observed"}: ${errorMessage(outcome.error)}`
}

/** What became of a set of changes. Every change that is in neither list was not published. */
export interface PublishedChanges {
  readonly applied: readonly FileEditPublication[]
  /** The paths whose real entry left its expected state, which stay as they are. */
  readonly conflicts: readonly string[]
  readonly end:
    | { readonly kind: "completed" }
    | { readonly kind: "interrupted" }
    | { readonly kind: "stopped"; readonly at: StoppedPublication }
    /** The publisher threw before a file could be named. */
    | { readonly kind: "failed"; readonly error: unknown }
}

export interface PublishProjectChanges {
  readonly root: string
  /** Published in this order. */
  readonly changes: readonly ProjectChange[]
  readonly signal?: AbortSignal
  /** Per path, whether its bytes hold conflict markers of a merge. */
  readonly conflictMarkers?: ReadonlyMap<string, boolean>
  /** Runs one operation of the shared publisher, with the caller's own context and observers. */
  readonly publish: (operation: Pick<FileEditOperationOptions, "paths" | "expected" | "admit" | "plan">) => Promise<FileEditPublicationOutcome>
}

/** Publishes changes made in a separate copy into the real directory, each under compare-and-swap with the state it
 *  expects, PUBLICATION_WINDOW files at a time. No link below `root` is followed, so no change lands outside it. The
 *  first change that neither lands nor conflicts ends the publication. */
export async function publishProjectChanges(input: PublishProjectChanges): Promise<PublishedChanges> {
  const { root, changes, signal } = input
  const applied: FileEditPublication[] = []
  const conflicts: string[] = []
  const ended = (end: PublishedChanges["end"]): PublishedChanges => ({ applied, conflicts, end })
  for (let start = 0; start < changes.length; start += PUBLICATION_WINDOW) {
    if (signal?.aborted) return ended({ kind: "interrupted" })
    let outcome: FileEditPublicationOutcome
    try {
      outcome = await input.publish(windowOperation(root, changes.slice(start, start + PUBLICATION_WINDOW), input.conflictMarkers))
    } catch (error) {
      return ended({ kind: "failed", error })
    }
    applied.push(...outcome.committedPrefix)
    if (outcome.status === "uncertain" && outcome.settlement === "committed") applied.push(outcome.current)
    if (outcome.status === "completed") conflicts.push(...outcome.conflicts)
    else return ended(outcome.status === "not_applied" && outcome.reason === "cancelled" ? { kind: "interrupted" } : { kind: "stopped", at: outcome })
  }
  return ended(signal?.aborted ? { kind: "interrupted" } : { kind: "completed" })
}

function windowOperation(root: string, changes: readonly ProjectChange[], conflictMarkers: ReadonlyMap<string, boolean> | undefined): Parameters<PublishProjectChanges["publish"]>[0] {
  const byPath = new Map(changes.map(change => [change.path, change]))
  const admitsLinks = changes.some(change => change.expected.kind === "link")
  return {
    paths: changes.map(change => change.path),
    expected: new Map(changes.map(change => [change.path, change.expected])),
    // The bytes are exact at any size.
    admit: resolvedPath => RetainedFileEditAuthority.admitWritable(resolvedPath, root, Number.POSITIVE_INFINITY, admitsLinks),
    plan: admitted => admitted.map((entry): PlannedFileEdit => {
      const change = byPath.get(entry.path)! // SAFETY: the publisher admits only the paths listed above, each a key of byPath.
      const metadata = change.after === undefined ? undefined : publicationMetadata(entry.authority, change)
      return { admitted: entry, after: change.after, ...(metadata ? { metadata } : {}), conflictMarkers: conflictMarkers?.get(entry.path) ?? false }
    }),
  }
}

/** A file that the work created carries its POSIX permission bits, so a script it made executable stays executable. An
 *  existing file keeps its own, as every publication does, also when the work's file was merged into one the project
 *  created meanwhile. A change that states its entry decides the executable mark and nothing else. */
function publicationMetadata(authority: FileEditAuthority, { mode, entry }: ProjectChange): ContainedFileMetadata | undefined {
  if (entry === "link") return { kind: "symlink" }
  const admitted = authority.admittedMetadata()
  const kept = admitted?.kind === "symlink" ? undefined : admitted
  if (entry === undefined) {
    if (kept) return undefined
    return process.platform !== "win32" && mode !== undefined ? { kind: "posix", mode } : authority.defaultPublicationMetadata()
  }
  const access = kept ?? authority.defaultPublicationMetadata()
  if (access?.kind !== "posix" || ((access.mode & 0o100) !== 0) === (entry === "executable")) return access
  // The mark goes to everyone who can read the file, as Git sets it.
  return { kind: "posix", mode: entry === "executable" ? access.mode | ((access.mode & 0o444) >> 2) : access.mode & ~0o111 }
}

/** The changes in the order in which no moved file is ever absent: writes first, then deletions (ARCH-TOOLS-014). Only
 *  a deletion whose path blocks a write goes before it: a file where a directory must be, a file in a directory where a
 *  file must be, or, with a `fold` that maps the names a file system cannot tell apart to one, another spelling of a
 *  written name or of a directory above it. `respelled` names those directories in their old spelling, the deepest
 *  first: a write takes the new spelling only when the old directory is gone. */
export function publicationSteps<Change extends { readonly path: string; readonly after: unknown }>(changes: readonly Change[], fold: (path: string) => string = path => path) {
  const writes = changes.filter(change => change.after !== undefined)
  const written = new Set(writes.map(change => fold(change.path)))
  const parents = new Set([...written].flatMap(parentPaths))
  const spelled = new Set(writes.flatMap(change => parentPaths(change.path)))
  const respelledAbove = ({ path }: Change): string[] => parentPaths(path).filter(parent => parents.has(fold(parent)) && !spelled.has(parent))
  const blocks = (change: Change): boolean => {
    const name = fold(change.path)
    return written.has(name) || parents.has(name) || parentPaths(name).some(parent => written.has(parent)) || respelledAbove(change).length > 0
  }
  const deletions = changes.filter(change => change.after === undefined)
  return {
    blocking: deletions.filter(blocks), writes, deletions: deletions.filter(change => !blocks(change)),
    respelled: deepestFirst(deletions.flatMap(respelledAbove)),
  }
}

/** Each directory once, and every directory after those in it. */
export function deepestFirst(directories: readonly string[]): string[] {
  return [...new Set(directories)].sort((left, right) => right.length - left.length)
}

/** Each directory above a relative path, outermost first. */
export function parentPaths(path: string): string[] {
  const parts = path.split(sep === "/" ? "/" : /[\\/]/)
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"))
}

/** Removes each directory of `paths` below `root` that holds nothing, and with `nested` also one that holds only
 *  empty directories. Only an empty directory is removed, never a file, so a directory that still holds a file, such as
 *  one a concurrent writer created or one whose deletion was not applied, stays as it is. A link is never followed, at
 *  the directory, at any directory above it, or below it, so no directory outside the project is removed. */
export function removeEmptyDirectories(root: string, paths: Iterable<string>, nested: boolean): void {
  const prune = (directory: string): void => {
    try {
      // Dirent kinds come from lstat, so a link below the directory is not entered.
      if (nested) for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) prune(join(directory, entry.name))
      rmdirSync(directory)
    } catch {
      // A directory that is not empty or not readable stays; nothing else depends on its removal.
    }
  }
  const realDirectory = (path: string): boolean => lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() === true
  for (const path of paths) if ([...parentPaths(path), path].every(realDirectory)) prune(join(root, path))
}
