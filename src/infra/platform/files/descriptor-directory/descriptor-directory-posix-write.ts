import { closeSync, fchmodSync, fsyncSync, writeFileSync, writeSync } from "node:fs";

/** Gives the open file its mode and text, durably, and closes it also when a step fails. */
export function writeAndClose(fd: number, content: string, mode: number): void {
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, content, "utf-8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** One chunk, whole. A single `writeSync` may take less than it was given. */
export function writeAll(fd: number, chunk: Uint8Array): void {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
  }
}
