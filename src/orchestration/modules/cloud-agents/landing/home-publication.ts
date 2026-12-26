import { createHash } from "node:crypto"
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { ContainedPathError } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { publishFileEdits, type FileEditPublication } from "../../../agent-runtime/tools/file-edits/file-edit-operation.js"
import { observeFileState, type ExpectedFileState } from "../../../agent-runtime/tools/file-edits/file-state.js"
import { deepestFirst, describeStop, parentPaths, PUBLICATION_WINDOW, publicationSteps, publishProjectChanges, removeEmptyDirectories, type ProjectChange } from "../../../agent-runtime/tools/file-edits/project-changes.js"
import { RetainedFileEditAuthority } from "../../../agent-runtime/tools/file-edits/retained-file-edit-host.js"
import type { TreeChange, TreeEntry } from "./git-directory.js"
import type { PrivateRepository } from "./private-repository.js"

/** The file content that one publication holds in memory, unless one file alone is larger. */
const WINDOW_BYTES = 64 * 1024 * 1024

/** Reads file contents for all publications of one pass, and reads ahead in the order in which they need them. So
 *  many small landings share one Git process, and at most WINDOW_BYTES are held, or one larger file. */
export class FileContents {
  #ahead: readonly string[]
  #held: ReadonlyMap<string, Buffer> = new Map()

  constructor(readonly repository: PrivateRepository, ids: readonly string[], readonly sizes: ReadonlyMap<string, number>) {
    this.#ahead = [...new Set(ids)]
  }

  /** The contents of `ids`, which one window of a publication holds. */
  async read(ids: readonly string[]): Promise<ReadonlyMap<string, Buffer>> {
    if (ids.every(id => this.#held.has(id))) return this.#held
    const wanted = new Set(ids)
    let bytes = 0
    const size = (id: string): number => this.sizes.get(id) ?? 0
    for (const id of wanted) bytes += size(id)
    let taken = 0
    for (const id of this.#ahead) {
      if (!wanted.has(id) && (bytes += size(id)) > WINDOW_BYTES) break
      wanted.add(id)
      taken++
    }
    this.#ahead = this.#ahead.slice(taken)
    this.#held = await this.repository.blobs([...wanted])
    return this.#held
  }
}

/** What became of one agent's merged changes. */
export interface DirectoryPublication {
  /** Each change that the directory now holds because of this publication. */
  readonly landed: readonly TreeChange[]
  readonly end:
    | { readonly kind: "published" }
    /** The directory is no longer as it was read, so the work must be merged with it again. */
    | { readonly kind: "changed" }
    | { readonly kind: "failed"; readonly reason: string; readonly files: readonly string[] }
}

interface PublicationInput {
  readonly repository: PrivateRepository
  /** The directory's entries as they were read. */
  readonly entries: ReadonlyMap<string, TreeEntry>
  readonly changes: readonly TreeChange[]
  readonly contents: FileContents
  /** Maps the names that the file system cannot tell apart to one. */
  readonly fold: (path: string) => string
  readonly onApplied: (publication: FileEditPublication) => Promise<void>
}

/** An entry of the directory that stands where the work needs another, and that the read state does not hold. */
interface Obstacle { readonly kind: "obstacle"; readonly path: string }

/** A real link of the project on a computer where the publisher can neither replace nor delete one. A new reading would
 *  find the same link, so the work is refused at once. */
interface FixedLink { readonly kind: "fixed_link" }

/** Publishes merged changes into the directory, each under compare-and-swap with the entry that the merge read.
 *  Nothing is published when any entry already differs from the read state. An entry that changes later stays as it is,
 *  and no file is then deleted, because the deletion can be the source of a move whose new file did not land. Never
 *  rejects, because only the answer names the changes that landed before an error. */
export async function publishIntoDirectory(input: PublicationInput): Promise<DirectoryPublication> {
  const landed = new Map<string, TreeChange>()
  const attempted = new Set<string>()
  const end = await publishSteps(input, landed, attempted).catch((error: unknown): DirectoryPublication["end"] =>
    ({ kind: "failed", reason: errorMessage(error), files: [...attempted].filter(path => !landed.has(path)) }))
  return { landed: [...landed.values()], end }
}

/** Adds each change to `landed` as soon as the directory holds it, and the paths of each window to `attempted` before
 *  its first step. */
async function publishSteps(input: PublicationInput, landed: Map<string, TreeChange>, attempted: Set<string>): Promise<DirectoryPublication["end"]> {
  const { repository } = input
  const inspected = await inspect(input)
  if ("kind" in inspected) return inspected

  const byPath = new Map(input.changes.map(change => [change.path, change]))
  const steps = publicationSteps(inspected.changes, input.fold)
  const publish = async (step: readonly PendingChange[]): Promise<DirectoryPublication["end"]> => {
    let changed = false
    for (const window of windows(step, input.contents.sizes)) {
      for (const { path } of window) attempted.add(path)
      const contents = await input.contents.read(window.flatMap(({ after }) => after === undefined ? [] : [after]))
      const { applied, conflicts, end } = await publishProjectChanges({
        root: repository.root,
        changes: window.map((change): ProjectChange => ({ ...change, after: change.after === undefined ? undefined : contents.get(change.after) })),
        publish: operation => publishFileEdits({ executionCwd: repository.root }, operation),
      })
      for (const publication of applied) {
        const { path } = publication.plan.admitted
        landed.set(path, byPath.get(path)!) // SAFETY: the publisher admits only the paths of this step, each a key of byPath.
        await input.onApplied(publication)
      }
      if (end.kind === "failed") return { kind: "failed", reason: end.error instanceof Error ? end.error.message : String(end.error), files: window.map(({ path }) => path) }
      if (end.kind === "stopped") return { kind: "failed", reason: describeStop(end.at), files: [end.at.current.plan.admitted.path] }
      changed ||= conflicts.length > 0
    }
    return { kind: changed ? "changed" : "published" }
  }

  const cleared = await publish(steps.blocking)
  if (cleared.kind !== "published") return cleared
  removeEmptyDirectories(repository.root, steps.respelled, false)
  // Git keeps no empty directory, so one that stands where a file must be holds nothing of the project.
  removeEmptyDirectories(repository.root, steps.writes.map(({ path }) => path), true)
  const written = await publish(steps.writes)
  if (written.kind !== "published") return written
  const deleted = await publish(steps.deletions)
  removeEmptyDirectories(repository.root, deepestFirst([...steps.blocking, ...steps.deletions].flatMap(({ path }) => parentPaths(path))), false)
  return deleted
}

/** A change whose content is still an object id, because the contents of a large landing do not fit in memory. */
type PendingChange = Omit<ProjectChange, "after"> & { readonly after: string | undefined }

/** Reads each entry that the changes replace, and answers the state that each publication expects. */
async function inspect(input: PublicationInput): Promise<{ readonly changes: readonly PendingChange[] } | Exclude<DirectoryPublication["end"], { readonly kind: "published" }>> {
  const { repository } = input
  const deleted = new Set(input.changes.filter(({ after }) => !after).map(({ path }) => input.fold(path)))
  const changes: PendingChange[] = []
  const obstacles = new Set<string>()
  const fixedLinks: string[] = []
  let changed = false
  for (const change of input.changes) {
    const expected = change.before ? expectedEntry(repository, change.path, change.before) : expectedAbsence(repository.root, change.path, path => deleted.has(input.fold(path)))
    if (expected === undefined) changed = true
    else if (expected.kind === "obstacle") obstacles.add(expected.path)
    else if (expected.kind === "fixed_link") fixedLinks.push(change.path)
    else changes.push({ path: change.path, after: change.after?.id, expected, ...(change.after ? { entry: entryKind(repository, change.after) } : {}) })
  }
  if (fixedLinks.length > 0) return { kind: "failed", reason: "The project holds a symbolic link here, and Flywheel cannot change or delete one on this computer", files: fixedLinks }
  const ignored: string[] = []
  for (const path of obstacles) if (!input.entries.has(path) && await repository.ignoresOnDisk(path)) ignored.push(path)
  // Another landing can never include an ignored file, so reading the directory again would change nothing.
  if (ignored.length > 0) return { kind: "failed", reason: "The project holds an entry that Git ignores where the work needs another", files: ignored }
  return changed || obstacles.size > 0 ? { kind: "changed" } : { changes }
}

/** The state of an entry that still is what the merge read, or undefined. */
function expectedEntry(repository: PrivateRepository, path: string, before: TreeEntry): ExpectedFileState | FixedLink | undefined {
  const target = join(repository.root, path)
  // The state is observed before the bytes are read, so a write between the two leaves a state that no longer holds.
  const observed = observeFileState(target)
  if (observed.kind === "link" && before.mode === "120000" && !repository.keeps.links) return { kind: "fixed_link" }
  if (entryKind(repository, before) === "link") return observed.kind === "link" && repository.blobId(Buffer.from(observed.target), before.id) === before.id ? observed : undefined
  if (observed.kind !== "file") return undefined
  let bytes: Buffer | undefined
  try {
    bytes = RetainedFileEditAuthority.readDetachedBytes(target, repository.root)
  } catch (error) {
    if (error instanceof ContainedPathError) return undefined
    throw error
  }
  const executable = lstatSync(target, { throwIfNoEntry: false })?.mode ?? 0
  if (!bytes || repository.blobId(bytes, before.id) !== before.id || (repository.keeps.executable && ((executable & 0o100) !== 0) !== (before.mode === "100755"))) return undefined
  return { ...observed, sha256: createHash("sha256").update(bytes).digest("hex") }
}

/** The expected absence of an entry that the work adds, or what stands in its way. `leaves` tells whether the same
 *  work deletes the entry at a path. */
function expectedAbsence(root: string, path: string, leaves: (path: string) => boolean): ExpectedFileState | Obstacle {
  const absent = { kind: "absent" } as const
  for (const parent of parentPaths(path)) {
    const stats = lstatSync(join(root, parent), { throwIfNoEntry: false })
    if (!stats) return absent
    if (!stats.isDirectory()) return leaves(parent) ? absent : { kind: "obstacle", path: parent }
  }
  const stats = lstatSync(join(root, path), { throwIfNoEntry: false })
  if (!stats) return absent
  const held = stats.isDirectory() ? filesBelow(root, path).find(file => !leaves(file)) : leaves(path) ? undefined : path
  return held === undefined ? absent : { kind: "obstacle", path: held }
}

function filesBelow(root: string, directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? filesBelow(root, `${directory}/${entry.name}`) : [`${directory}/${entry.name}`])
}

/** The entry that a tree entry is in the directory. Where the file system keeps no links, Git holds a link as a file with
 *  the target text. */
function entryKind(repository: PrivateRepository, { mode }: TreeEntry): NonNullable<ProjectChange["entry"]> {
  if (mode === "120000" && repository.keeps.links) return "link"
  return mode === "100755" ? "executable" : "file"
}

function* windows(changes: readonly PendingChange[], sizes: ReadonlyMap<string, number>): Generator<readonly PendingChange[]> {
  let window: PendingChange[] = []
  let bytes = 0
  for (const change of changes) {
    const size = change.after === undefined ? 0 : sizes.get(change.after) ?? 0
    if (window.length > 0 && (window.length === PUBLICATION_WINDOW || bytes + size > WINDOW_BYTES)) {
      yield window
      window = []
      bytes = 0
    }
    window.push(change)
    bytes += size
  }
  if (window.length > 0) yield window
}
