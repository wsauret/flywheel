import { fstatSync, readSync, type BigIntStats } from "node:fs";
import { ContainedFileChangedError, ContainedFileTooLargeError, ContainedPathError, type ContainedFileRange, type ContainedRangeRequest } from "./descriptor-directory-contract.js";

/** The version that `ContainedFileRange` states. Needs bigint stats: a number rounds the time and a Windows file index. */
export function fileVersion({ dev, ino, size, mtimeNs }: BigIntStats): string {
  return `${dev}:${ino}-${size}-${mtimeNs}`;
}

/** The length of the part of a file of `size` bytes that `request` selects. */
export function rangeLength(size: number, { offset, length }: ContainedRangeRequest): number {
  return Math.max(0, Math.min(length, size - offset));
}

/** Reads one range through an open descriptor, which stays the caller's to close. */
export function readDescriptorRange(fd: number, request: ContainedRangeRequest): ContainedFileRange {
  const stats = fstatSync(fd, { bigint: true });
  if (!stats.isFile()) throw new ContainedPathError("the contained read target is not a regular file");
  const size = Number(stats.size);
  if (size > request.maxBytes) throw new ContainedFileTooLargeError(request.maxBytes);
  const content = Buffer.alloc(rangeLength(size, request));
  for (let filled = 0; filled < content.length;) {
    const read = readSync(fd, content, filled, content.length - filled, request.offset + filled);
    if (read === 0) throw new ContainedFileChangedError();
    filled += read;
  }
  const version = fileVersion(stats);
  if (fileVersion(fstatSync(fd, { bigint: true })) !== version) throw new ContainedFileChangedError();
  return { content, size, version };
}
