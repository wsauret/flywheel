import { randomBytes } from "node:crypto"
import { sameFileMetadata, type ContainedDirectory, type ContainedFileMetadata, type ContainedFileSnapshot, type FileMutationAttemptResult } from "./descriptor-directory-contract.js"

/** One change of one file below a directory that the caller holds open. */
export interface EditPublicationRequest {
  /** Names the target in messages. No step resolves it. */
  readonly path: string
  readonly name: string
  /** The directories between the held directory and the target that were absent at admission, outermost first. */
  readonly missingDirectories: readonly string[]
  /** What admission found at the target, which the change replaces, or undefined when no file was there. */
  readonly admitted: ContainedFileSnapshot | undefined
  /** The largest target that admission reads. */
  readonly maxBytes: number
  /** The new bytes, or undefined to delete the target. */
  readonly bytes: Uint8Array | undefined
  /** The access that the new bytes get. Defaults to the admitted target's, or to a new project file's permissions
   *  when no file was there. */
  readonly metadata: ContainedFileMetadata | undefined
}

/** A published file as the read back found it. Its bytes are the ones that were published. */
type PublishedFile = Omit<ContainedFileSnapshot, "content">

/** How one publication ended. `not_applied` proves that the target is as it was, and `indeterminate` proves nothing.
 *  `published` names what the read back found, or nothing after a deletion. `unverified` is a change that landed and
 *  whose read back then failed. */
export type EditPublicationResult =
  | { readonly status: "published"; readonly after: PublishedFile | undefined }
  | { readonly status: "not_applied" | "indeterminate" | "unverified"; readonly error: Error }

/** Publishes one change under compare-and-swap with the admitted target, and reads the target back through the same
 *  directory. It is one synchronous step, so no other publication on its thread runs between the two. Directories
 *  that it creates stay, also when the publication then fails. Never throws. */
export function publishEdit(directory: ContainedDirectory, request: EditPublicationRequest): EditPublicationResult {
  const missing = request.bytes === undefined ? [] : request.missingDirectories
  // A directory that this step creates already changes the project, so a failure after that proves nothing.
  const refused = missing.length > 0 ? "indeterminate" : "not_applied"
  const created: ContainedDirectory[] = []
  let landed = false
  try {
    let parent = directory
    for (const component of missing) {
      parent = parent.openChild(component, { defaultPermissions: true })
      created.push(parent)
    }
    const attempt = attemptChange(parent, request)
    if (attempt.status !== "published") return attempt.status === "not_applied" ? { ...attempt, status: refused } : attempt
    landed = true
    return { status: "published", after: readBack(parent, request) }
  } catch (error) {
    return { status: landed ? "unverified" : refused, error: error instanceof Error ? error : new Error(String(error)) }
  } finally {
    for (const child of created) child.close()
  }
}

function attemptChange(parent: ContainedDirectory, { path, name, admitted, bytes, metadata }: EditPublicationRequest): FileMutationAttemptResult {
  if (bytes !== undefined) {
    const pending = `.flywheel-edit.${process.pid}.${randomBytes(8).toString("hex")}`
    return parent.publishFileBytesThrough(pending, name, bytes, admitted, metadata ?? admitted?.metadata ?? newProjectFileMetadata(parent))
  }
  if (!admitted) return { status: "not_applied", error: new Error(`${path} was absent when deletion was admitted`) }
  return parent.removeFileIfSnapshot(name, admitted)
}

/** Verifies the exact bytes and the requested access metadata, or that no entry occupies the name of a deleted target. */
function readBack(parent: ContainedDirectory, { path, name, admitted, maxBytes, bytes, metadata }: EditPublicationRequest): PublishedFile | undefined {
  if (bytes === undefined) {
    if (parent.hasEntry(name)) throw new Error(`${path} is not absent after publication`)
    return undefined
  }
  const expected = metadata ?? admitted?.metadata
  const actual = expected?.kind === "symlink" ? parent.readLinkSnapshot(name) : parent.readFileSnapshot(name, Math.max(maxBytes, bytes.byteLength))
  if (!actual) throw new Error(`${path} is absent after publication`)
  const { content, ...file } = actual
  if (!content.equals(bytes)) throw new Error(`${path} contains different bytes after publication`)
  if (expected && !sameFileMetadata(file.metadata, expected)) throw new Error(`${path} has different access metadata after publication`)
  return file
}

/** A project file is the user's, so a new one gets the permissions the user's own tools would give it, 0666 less the
 *  umask, not the owner-only default the contained directory gives Flywheel's private files. Undefined when the
 *  backend states the access of a new file only after it exists. */
export function newProjectFileMetadata(directory: ContainedDirectory): ContainedFileMetadata | undefined {
  const backend = directory.defaultFileMetadata()
  return backend?.kind === "posix" ? { kind: "posix", mode: 0o666 & ~process.umask() } : backend
}
