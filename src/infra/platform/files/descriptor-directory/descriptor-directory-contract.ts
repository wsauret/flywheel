/** The platform-neutral contract for one directory held open for a bounded
 * operation window. Platform backends own descriptors and native calls; callers
 * depend only on these validated entry operations. */

import type { EntryLocks } from "./entry-locks.js";

export interface ContainedDirectoryOptions {
  /** Tighten every directory this walk creates or opens to owner-only. */
  readonly privateDirectories?: boolean;
  /** Create a missing directory with the process's default permissions, 0777
   *  less the umask, as the user's own tools create one in a project. Without
   *  it a created POSIX directory is owner-only. A Windows directory inherits
   *  its parent's access either way. */
  readonly defaultPermissions?: boolean;
  /** Refuse a symlink at the base's own final component. */
  readonly noFollowBase?: boolean;
  /** The caller only reads, so a Windows volume that cannot carry a retained
   *  publication, such as a network share or a FAT drive, is admitted too. */
  readonly readOnly?: boolean;
}

export interface ContainedStreamOptions {
  /** The most this entry may hold. A source that delivers more is refused. */
  readonly maxBytes: number;
  readonly mode?: number;
  /** The caller's cancellation, checked between chunks. */
  readonly signal?: AbortSignal;
}

export interface ContainedOwnedFile {
  readonly content: Buffer;
  readonly linkCount: number;
  readonly executable: boolean;
}

export type ContainedFileMetadata =
  | { readonly kind: "posix"; readonly mode: number }
  | { readonly kind: "win32"; readonly dacl: Buffer }
  /** The entry is a symbolic link, whose content is its target text. Only a POSIX backend reads or publishes one. */
  | { readonly kind: "symlink" };

export interface ContainedFileSnapshot extends ContainedOwnedFile {
  /** Stable identity of the opened object, not of its path spelling. */
  readonly identity: string;
  readonly metadata: ContainedFileMetadata;
}

export interface ContainedRangeRequest {
  readonly offset: number;
  /** The most bytes to return. The range ends at the end of the file. */
  readonly length: number;
  /** The most that the whole file may hold, not the range alone. */
  readonly maxBytes: number;
}

export interface ContainedFileRange {
  readonly content: Buffer;
  /** The size of the whole file. */
  readonly size: number;
  /** Equal for two reads only when they opened the same object with the same size and the same modification time, at
   *  the full precision of the file system. */
  readonly version: string;
}

/**
 * Metadata read from the same no-follow file authority used to classify one directory entry. `createdAt` and
 * `updatedAt` are Unix milliseconds equal to the `birthtimeMs` and `mtimeMs` that `fs.lstatSync` reports.
 */
export interface ContainedRegularFileEntry {
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type FileMutationAttemptResult =
  | { readonly status: "published" }
  | { readonly status: "not_applied"; readonly error: Error }
  | { readonly status: "indeterminate"; readonly error: Error };

export interface ContainedDirectory {
  openChild(name: string, options?: ContainedDirectoryOptions): ContainedDirectory;
  openExistingChild(name: string): ContainedDirectory | undefined;
  readFile(name: string, maxBytes: number): Buffer | undefined;
  readOwnedFile(name: string, maxBytes: number): ContainedOwnedFile | undefined;
  readFileSnapshot(name: string, maxBytes: number): ContainedFileSnapshot | undefined;
  /** One range of the regular file at `name`, or undefined when nothing is there. Opens the entry once, never a link,
   *  and never waits for the writer of a named pipe. Throws `ContainedFileTooLargeError` for a file over `maxBytes`,
   *  `ContainedFileChangedError` for one that changed during the read, and `ContainedPathError` for an entry that is
   *  no regular file, with the code `ELOOP` when it is a link. */
  readFileRange(name: string, request: ContainedRangeRequest): ContainedFileRange | undefined;
  /** The symbolic link at `name` itself, never what it names, or undefined when no link is there. A backend that
   *  publishes no links always answers undefined. */
  readLinkSnapshot(name: string): ContainedFileSnapshot | undefined;
  writeFile(name: string, content: string | Uint8Array): Error | undefined;
  /** Atomically replaces the named entry without reading its previous bytes. Throws before publication; returns any post-publication durability error. */
  publishFileThrough(pending: string, name: string, content: string, mode?: number): Error | undefined;
  /** Replaces the expected entry with a regular file of these bytes, or with a link to them when `publicationMetadata`
   *  is a link's. */
  publishFileBytesThrough(pending: string, name: string, content: Uint8Array, expected: ContainedFileSnapshot | undefined, publicationMetadata?: ContainedFileMetadata): FileMutationAttemptResult;
  /** Returns exact access metadata for a newly published file when deterministic on this backend. */
  defaultFileMetadata(): ContainedFileMetadata | undefined;
  /** Publishes `name` as a link to the relative directory `target`, through
   *  the pending name and one rename, so a reader sees the old target or the
   *  new one. A symlink on POSIX; on Windows a pointer file whose text is the
   *  target, which the Windows launcher reads. */
  publishLink(pending: string, name: string, target: string): void;
  /** The directory the link at `name` resolves to, whose `canonicalPath()` is
   *  that physical directory, or nothing when there is no link or it names
   *  nothing. */
  openLinkedChild(name: string): ContainedDirectory | undefined;
  createExclusive(name: string, content: string): boolean;
  /** The kernel locks of this directory's entries, absent on a platform that has none. */
  readonly entryLocks?: EntryLocks | undefined;
  writeStreamExclusive(
    name: string,
    source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options: ContainedStreamOptions,
  ): Promise<number>;
  linkFile(existing: string, name: string): boolean;
  removeFile(name: string): void;
  removeFileIfSnapshot(name: string, expected: ContainedFileSnapshot): FileMutationAttemptResult;
  removeTree(name: string): void;
  removeEmptyChild(name: string): boolean;
  hasEntry(name: string): boolean;
  entryNames(): readonly string[];
  directoryEntryNames(): readonly string[];
  regularFileEntries(): readonly ContainedRegularFileEntry[];
  regularFileModifiedAt(name: string): number;
  canonicalPath(): string;
  /** Return false if absent. Refuse links and non-files without opening the entry or changing permissions. */
  hasRegularFile(name: string): boolean;
  /** Restrict this directory to its owner after the caller accepts its contents. */
  makePrivate(): void;
  admitPrivateFile(name: string): boolean;
  syncFile(name: string): void;
  syncDirectory(): void;
  renameInto(name: string, target: ContainedDirectory, targetName: string): void;
  requireSamePathAs(dirPath: string): void;
  identity(): string;
  /** This directory as a value that another thread of this process can work
   *  through, or undefined on a backend whose directories stay on the thread that
   *  opened them. The lender keeps the directory open until the borrower is
   *  done, because the system gives a closed descriptor to the next file. */
  lend(): LentDirectory | undefined;
  close(): void;
}

/** A held directory lent to another thread. Its descriptor belongs to the whole
 *  process, and the lender alone closes it. */
export interface LentDirectory {
  readonly kind: "descriptor";
  readonly fd: number;
  readonly path: string;
}

export interface ContainedDirectoryBackend {
  open(baseDir: string, dirs: readonly string[], options: ContainedDirectoryOptions): ContainedDirectory;
  openExisting(baseDir: string, dirs: readonly string[], options: ContainedDirectoryOptions): ContainedDirectory | undefined;
}

/** The canonical error for a path that is not the entry the caller owns. */
export class ContainedPathError extends Error {}

/** Access metadata equality within one platform; metadata from different platforms never matches. */
export function sameFileMetadata(actual: ContainedFileMetadata, expected: ContainedFileMetadata): boolean {
  if (actual.kind === "posix" && expected.kind === "posix") return actual.mode === expected.mode;
  if (actual.kind === "win32" && expected.kind === "win32") return actual.dacl.equals(expected.dacl);
  return actual.kind === "symlink" && expected.kind === "symlink";
}

/** A regular contained file exceeded the caller's explicit admission bound. */
export class ContainedFileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the contained file exceeds its ${maxBytes}-byte read limit`);
    this.name = "ContainedFileTooLargeError";
  }
}

/** A contained file changed while a range of it was read, so the bytes belong to no one version. */
export class ContainedFileChangedError extends Error {
  constructor() {
    super("the contained file changed while it was read");
    this.name = "ContainedFileChangedError";
  }
}

/** The compare-and-swap precondition: same object, same bytes, same link count and access. Two absences match. */
export function sameFileSnapshot(actual: ContainedFileSnapshot | undefined, expected: ContainedFileSnapshot | undefined): boolean {
  if (!actual || !expected) return actual === expected;
  return actual.identity === expected.identity && actual.content.equals(expected.content)
    && actual.linkCount === expected.linkCount && actual.executable === expected.executable
    && sameFileMetadata(actual.metadata, expected.metadata);
}

/** Validate one directory entry name without applying a platform encoding. */
export function validateComponent(name: string): void {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error(`a contained operation takes one path component, not ${JSON.stringify(name)}`);
  }
}
