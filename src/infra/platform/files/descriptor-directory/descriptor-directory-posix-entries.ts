import { closeSync, constants, fstatSync } from "node:fs";
import type { ContainedRegularFileEntry } from "./descriptor-directory-contract.js";
import { escapeFailure, isErrnoCode } from "./descriptor-directory-posix-errors.js";
import { openAt } from "./open-at.js";
import type { DirectoryEntry } from "./read-dir-at.js";

/** Every component below the base: a directory, and never a link. */
export const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

/** Every open of an existing entry the POSIX backend admits: the entry itself, never
 * a link at its name, and never a wait for the writer of a named pipe put in its
 * place. */
export const EXISTING_ENTRY_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Resolve filesystem entries whose directory stream reports no useful type. */
export function isDirectoryEntryAt(parent: number, entry: DirectoryEntry): boolean {
  if (entry.type === "directory") return true;
  if (entry.type !== "other") return false;
  let fd: number;
  try {
    fd = openAt(parent, entry.name, DIRECTORY_FLAGS);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR") || isErrnoCode(err, "ELOOP")) return false;
    throw escapeFailure(err, "classify-directory-entry");
  }
  closeSync(fd);
  return true;
}

export function regularFileEntryAt(parent: number, entry: DirectoryEntry): ContainedRegularFileEntry | undefined {
  if (entry.type === "directory" || entry.type === "symlink") return undefined;
  let fd: number;
  try {
    fd = openAt(parent, entry.name, EXISTING_ENTRY_FLAGS);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR") || isErrnoCode(err, "ELOOP")) return undefined;
    throw escapeFailure(err, "classify-regular-file-entry");
  }
  try {
    const stats = fstatSync(fd);
    return stats.isFile()
      ? { name: entry.name, createdAt: stats.birthtimeMs, updatedAt: stats.mtimeMs }
      : undefined;
  } finally {
    closeSync(fd);
  }
}
