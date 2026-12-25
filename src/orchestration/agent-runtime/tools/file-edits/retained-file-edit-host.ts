import { createHash, randomBytes } from "node:crypto"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { sameFileMetadata, type ContainedDirectory, type ContainedFileMetadata, type ContainedFileSnapshot, type FileMutationAttemptResult } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js"
import { runInTaskTurn } from "../../../../infra/process/task-scheduling.js"

/** The identity and size of an admitted target file. */
export interface AdmittedFileSummary {
  readonly identity: string
  readonly byteLength: number
}

/** The largest file a text edit admits or encodes. Exact bytes admitted with a larger bound publish at any size. */
export const MAX_FILE_EDIT_BYTES = 16 * 1024 * 1024

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const utf8Encoder = new TextEncoder()

/** Retains one physical parent authority and the target state admitted through it. */
export class RetainedFileEditAuthority {
  readonly path: string
  readonly name: string
  readonly canonicalPath: string
  /** What admission found at the target, or undefined when no file was there. */
  readonly admittedFile: AdmittedFileSummary | undefined
  /** The compare-and-swap baseline of every later check and publication; only detached copies leave the class. */
  readonly #snapshot: ContainedFileSnapshot | undefined
  readonly text: string | undefined
  readonly mayCreateMissingParents: boolean
  #directory: ContainedDirectory
  readonly #missingDirectories: readonly string[]
  /** The admission bound, which every later read of the target keeps. */
  readonly #maxBytes: number
  #sha256: string | undefined
  #closed = false

  private constructor(path: string, canonicalPath: string, { directory, missingDirectories, name, snapshot, text }: OpenedTarget, maxBytes: number) {
    this.path = path
    this.#maxBytes = maxBytes
    this.#directory = directory
    this.#missingDirectories = missingDirectories
    this.name = name
    this.canonicalPath = canonicalPath
    this.#snapshot = snapshot
    this.admittedFile = snapshot ? Object.freeze({ identity: snapshot.identity, byteLength: snapshot.content.byteLength }) : undefined
    this.text = text
    this.mayCreateMissingParents = missingDirectories.length > 0
  }

  /** Admits an existing strict UTF-8 regular file within the caller's byte bound. */
  static async admit(path: string, maxBytes = MAX_FILE_EDIT_BYTES): Promise<RetainedFileEditAuthority> {
    const authority = await RetainedFileEditAuthority.admitWritable(path, dirname(path), maxBytes)
    if (!authority.#snapshot) {
      authority.close()
      throw new Error(`${path} does not exist`)
    }
    if (authority.text === undefined) {
      authority.close()
      throw new Error(`${path} is not valid UTF-8`)
    }
    return authority
  }

  /** Retains the nearest existing directory below a selected ancestor without creating missing descendants.
   * The selected ancestor may be reached through a symlink; no directory below it is, so a symlink or
   * non-directory that holds part of the path below it refuses admission with a `ContainedPathError`.
   * The mutation queue orders writers by `canonicalPath`, so it must name the directory that the authority holds. A
   * link on the path can move while the path is resolved, so the target counts as opened only when the path led to
   * the same file before and after.
   * Opening and reading the target blocks the calling thread, so each try takes a turn of the shared task slice. */
  static async admitWritable(path: string, selectedAncestor?: string, maxBytes = MAX_FILE_EDIT_BYTES): Promise<RetainedFileEditAuthority> {
    let canonicalPath = await resolveCanonicalMutationPath(path)
    for (;;) {
      const target = await runInTaskTurn("file-edit-admission", () => openTarget(path, selectedAncestor, maxBytes))
      const settledPath = await resolveCanonicalMutationPath(path)
      if (settledPath === canonicalPath) return new RetainedFileEditAuthority(path, canonicalPath, target, maxBytes)
      target.directory.close()
      canonicalPath = settledPath
    }
  }

  /** Reads a file's bytes through the same no-follow walk below a selected ancestor that `admitWritable` uses, at any
   *  size, or undefined when no file is there. The bytes are detached: the directory that they were read through is
   *  closed before they return, so no retained snapshot shares them. Throws `ContainedPathError` when a link or a
   *  non-directory holds part of the path, or a non-regular file holds the path itself. */
  static readDetachedBytes(path: string, selectedAncestor: string): Buffer | undefined {
    const { directory, snapshot } = openTarget(path, selectedAncestor, Number.POSITIVE_INFINITY)
    directory.close()
    return snapshot?.content
  }

  /** The strict UTF-8 text that a text edit of `path` would admit, or undefined when no file is there. It reads on the
   *  calling thread and retains nothing. */
  static readDetachedText(path: string): string | undefined {
    const { directory, snapshot, text } = openTarget(path, undefined, MAX_FILE_EDIT_BYTES)
    directory.close()
    if (snapshot && text === undefined) throw new Error(`${path} is not valid UTF-8`)
    return text
  }

  /** A detached copy of the admitted target state, or undefined when no file was there. Changing the copy never
   *  changes the baseline that publish and delete compare against. */
  admittedSnapshot(): ContainedFileSnapshot | undefined {
    return this.#snapshot && { ...this.#snapshot, content: Buffer.from(this.#snapshot.content), metadata: detachedMetadata(this.#snapshot.metadata) }
  }

  /** A detached copy of the admitted target's access metadata, or undefined when no file was there. */
  admittedMetadata(): ContainedFileMetadata | undefined {
    return this.#snapshot && detachedMetadata(this.#snapshot.metadata)
  }

  /** The SHA-256 hex digest of the admitted bytes, or undefined when no file was there. It hashes the baseline in
   *  place, so no copy of the bytes is made, and it hashes them once. */
  admittedSha256(): string | undefined {
    if (!this.#snapshot) return undefined
    this.#sha256 ??= createHash("sha256").update(this.#snapshot.content).digest("hex")
    return this.#sha256
  }

  /** The detached admitted state of a target that must exist. */
  existingSnapshot(): ContainedFileSnapshot {
    const snapshot = this.admittedSnapshot()
    if (!snapshot) throw new Error(`${this.path} does not exist`)
    return snapshot
  }

  strictText(): string {
    if (this.text === undefined) throw new Error(`${this.path} is not valid UTF-8`)
    return this.text
  }

  encode(content: string): Buffer {
    const bytes = Buffer.from(utf8Encoder.encode(content))
    if (bytes.byteLength > MAX_FILE_EDIT_BYTES) throw new Error(`${this.path} exceeds the ${MAX_FILE_EDIT_BYTES}-byte edit limit`)
    return bytes
  }

  /** Publishes bytes through the retained parent. Metadata defaults to the admitted target, or to a new project file's
   *  permissions when there is none, and can be overridden for a move destination. */
  publish(bytes: Uint8Array, publicationMetadata: ContainedFileMetadata | undefined = this.#snapshot?.metadata ?? this.#newFileMetadata()): FileMutationAttemptResult {
    this.#requireOpen()
    const parentMaterializationStarted = this.mayCreateMissingParents
    try {
      this.#materializeParent()
      const pending = `.flywheel-edit.${process.pid}.${randomBytes(8).toString("hex")}`
      const result = this.#directory.publishFileBytesThrough(pending, this.name, bytes, this.#snapshot, publicationMetadata)
      return result.status === "not_applied" && parentMaterializationStarted ? { ...result, status: "indeterminate" } : result
    } catch (error) {
      return {
        status: parentMaterializationStarted ? "indeterminate" : "not_applied",
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }
  }

  /** Deletes the admitted existing target through the retained parent. */
  delete(): FileMutationAttemptResult {
    this.#requireOpen()
    if (!this.#snapshot) return { status: "not_applied", error: new Error(`${this.path} was absent when deletion was admitted`) }
    return this.#directory.removeFileIfSnapshot(this.name, this.#snapshot)
  }

  /** Reads through the retained parent and verifies exact bytes and requested access metadata. */
  readBackAndVerify(expectedBytes: Uint8Array, expectedMetadata: ContainedFileMetadata | undefined = this.#snapshot?.metadata): ContainedFileSnapshot {
    this.#requireOpen()
    const actual = this.#directory.readFileSnapshot(this.name, Math.max(this.#maxBytes, expectedBytes.byteLength))
    if (!actual) throw new Error(`${this.path} is absent after publication`)
    if (!actual.content.equals(Buffer.from(expectedBytes))) throw new Error(`${this.path} contains different bytes after publication`)
    if (expectedMetadata && !sameFileMetadata(actual.metadata, expectedMetadata)) throw new Error(`${this.path} has different access metadata after publication`)
    return actual
  }

  /** Verifies through the retained parent that no entry occupies the target name. */
  verifyAbsent(): void {
    this.#requireOpen()
    if (this.#missingDirectories.length !== 0) return
    if (this.#directory.hasEntry(this.name)) throw new Error(`${this.path} is not absent after publication`)
  }

  /** Returns the exact access metadata of a new project file when it can be known before an add. */
  defaultPublicationMetadata(): ContainedFileMetadata | undefined {
    this.#requireOpen()
    return this.#newFileMetadata()
  }

  /** A project file is the user's, so a new one gets the permissions the user's own tools would give it, 0666 less
   *  the umask, not the owner-only default the contained directory gives Flywheel's private files. */
  #newFileMetadata(): ContainedFileMetadata | undefined {
    const backend = this.#directory.defaultFileMetadata()
    return backend?.kind === "posix" ? { kind: "posix", mode: 0o666 & ~process.umask() } : backend
  }
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#directory.close()
  }

  #materializeParent(): void {
    for (const component of this.#missingDirectories) {
      const child = this.#directory.openChild(component, { defaultPermissions: true })
      this.#directory.close()
      this.#directory = child
    }
  }

  #requireOpen(): void {
    if (this.#closed) throw new Error(`${this.path} file edit authority is closed`)
  }
}

/** One opened target: its nearest existing directory, held open, and what that directory holds under its name. */
interface OpenedTarget {
  readonly directory: ContainedDirectory
  readonly missingDirectories: readonly string[]
  readonly name: string
  readonly snapshot: ContainedFileSnapshot | undefined
  readonly text: string | undefined
}

function openTarget(path: string, selectedAncestor: string | undefined, maxBytes: number): OpenedTarget {
  const target = resolve(path)
  const ancestor = selectedAncestor ?? deepestExistingParent(target)
  const selected = resolve(ancestor)
  const suffix = relative(selected, target)
  if (suffix === "" || isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`)) {
    throw new Error(`${path} is not a file below the selected ancestor ${ancestor}`)
  }
  const components = suffix.split(sep)
  const name = components.pop()
  if (!name) throw new Error(`${path} has no file name`)
  const opened = openExistingContainedDirectory(selected, [], { noFollowBase: false })
  if (!opened) throw new Error(`${ancestor} does not exist`)
  let directory: ContainedDirectory = opened
  let existingCount = 0
  try {
    for (const component of components) {
      const child = directory.openExistingChild(component)
      if (!child) break
      directory.close()
      directory = child
      existingCount += 1
    }
    const missingDirectories = components.slice(existingCount)
    const snapshot = missingDirectories.length === 0 ? directory.readFileSnapshot(name, maxBytes) : undefined
    const text = snapshot && snapshot.content.byteLength <= MAX_FILE_EDIT_BYTES ? decodeOptionalUtf8(snapshot.content) : undefined
    return { directory, missingDirectories, name, snapshot, text }
  } catch (error) {
    directory.close()
    throw error
  }
}

function deepestExistingParent(target: string): string {
  let candidate = dirname(target)
  for (;;) {
    const directory = openExistingContainedDirectory(candidate, [], { noFollowBase: false })
    if (directory) {
      directory.close()
      return candidate
    }
    const parent = dirname(candidate)
    if (parent === candidate) throw new Error(`${target} has no existing parent directory`)
    candidate = parent
  }
}

function detachedMetadata(metadata: ContainedFileMetadata): ContainedFileMetadata {
  return metadata.kind === "win32" ? { kind: "win32", dacl: Buffer.from(metadata.dacl) } : metadata
}

function decodeOptionalUtf8(content: Uint8Array): string | undefined {
  try { return utf8Decoder.decode(content) } catch { return undefined }
}

