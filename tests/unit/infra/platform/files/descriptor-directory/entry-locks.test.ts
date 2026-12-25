import { describe, expect, test } from "bun:test";
import { linkSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { entryLocksOver } from "../../../../../../src/infra/platform/files/descriptor-directory/entry-locks.js";
import { openContainedDirectory } from "../../../../../../src/infra/platform/files/descriptor-directory.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

/** The open flags of each descriptor of this process that has `file` open. */
function openFlags(file: string): readonly number[] {
  const { ino } = statSync(file);
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      return statSync(`/proc/self/fd/${fd}`).ino === ino ? [Number.parseInt(/^flags:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf-8"))?.[1] ?? "0", 8)] : [];
    } catch {
      return [];
    }
  });
}

describe.skipIf(process.platform !== "linux")("entry locks", () => {
  test.each(["path", "contained"])("a %s entry stays locked under a second name until its holder releases it, and no child process gets the descriptor", (adapter) => {
    const path = temporaryDirectory("entry-locks-");
    const contained = openContainedDirectory(path, []);
    try {
      const locks = (adapter === "contained" ? contained.entryLocks : entryLocksOver({
        open: (name, flags, mode) => openSync(join(path, name), flags, mode),
        remove: (name) => { unlinkSync(join(path, name)); },
      })) ?? expect.unreachable("Linux has entry locks");
      const { dev } = statSync(path);
      const held = locks.create("pending", String) ?? expect.unreachable("this file system gives locks");
      expect(readFileSync(join(path, "pending"), "utf-8")).toBe(String(dev));
      linkSync(join(path, "pending"), join(path, "record"));
      unlinkSync(join(path, "pending"));
      expect([locks.state("record", dev), locks.state("record", dev), locks.state("record", dev + 1)]).toEqual(["held", "held", "another-device"]);
      const flags = openFlags(join(path, "record"));
      expect(flags).toHaveLength(1);
      expect((flags[0] ?? 0) & 0o2000000).toBe(0o2000000);
      held.release();
      expect([locks.state("record", dev), locks.state("absent", dev)]).toEqual(["free", "free"]);
    } finally {
      contained.close();
    }
  });

  test("a failed write leaves no entry and no lock", () => {
    const path = temporaryDirectory("entry-locks-failed-");
    const contained = openContainedDirectory(path, []);
    try {
      expect(() => contained.entryLocks?.create("record", () => { throw new Error("no content"); })).toThrow("no content");
      expect(readdirSync(path)).toEqual([]);
    } finally {
      contained.close();
    }
  });
});

test.skipIf(process.platform === "linux")("a platform without pid namespaces has no entry locks", () => {
  expect(entryLocksOver({ open: () => expect.unreachable("nothing opens"), remove: () => {} })).toBeUndefined();
});