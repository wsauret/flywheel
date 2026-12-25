import { expect } from "bun:test";
import type { LockDirectory } from "../../src/infra/process/locks/ownership-file-lock.js";

/** A lock directory held in memory, for a case about the protocol rather than
 *  the file system, which walks the whole retry ladder to its refusal. Every
 *  attempt of the path adapter writes and fsyncs an owner file, and under the
 *  I/O of a full parallel suite those nine fsyncs stretch one case from about
 *  90 ms to more than the 5 s test deadline. */
export function memoryLockDirectory(initial: ReadonlyArray<readonly [string, string]>): LockDirectory {
  const entries = new Map<string, string>();
  const writtenAt = Date.now();
  const create = (name: string, content: string): boolean => {
    if (entries.has(name)) return false;
    entries.set(name, content);
    return true;
  };
  for (const [name, content] of initial) create(name, content);
  return {
    readFile: (name) => {
      const found = entries.get(name);
      return found === undefined ? undefined : Buffer.from(found);
    },
    createExclusive: create,
    linkFile: (existing, name) => create(name, entries.get(existing) ?? expect.unreachable(`no entry '${existing}'`)),
    removeFile: (name) => {
      entries.delete(name);
    },
    entryNames: () => [...entries.keys()],
    regularFileModifiedAt: () => writtenAt,
  };
}

/** What one entry of the directory holds, or undefined when it is absent. */
export function contentOf(directory: LockDirectory, name: string): string | undefined {
  return directory.readFile(name, 4096)?.toString("utf-8");
}
