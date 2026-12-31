import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { FFIType } from "bun:ffi";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentBuffer } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-posix-component.js";
import { isDirectoryEntryAt } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-posix-entries.js";
import { posixContainedDirectoryBackend } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-posix.js";
import { ContainedFileChangedError, ContainedFileTooLargeError, ContainedPathError, type ContainedDirectory } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import { bindLibc } from "../../../../../../src/infra/platform/libc.js";

const isPosix = process.platform === "linux" || process.platform === "darwin";
let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "flywheel-descriptor-posix-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function withBase<T>(use: (directory: ContainedDirectory) => T): T {
  const directory = posixContainedDirectoryBackend.open(base, [], {});
  try {
    return use(directory);
  } finally {
    directory.close();
  }
}

describe("POSIX component encoding", () => {
  it.skipIf(!isPosix)("encodes one validated component without rewriting legal backslashes", () => {
    expect(componentBuffer("folder\\name")).toEqual(Buffer.from("folder\\name\0"));

    withBase((directory) => {
      expect(directory.writeFile("folder\\name", "content")).toBeUndefined();
      expect(directory.readFile("folder\\name", 64)?.toString("utf8")).toBe("content");
    });
  });

  it.skipIf(!isPosix)("rejects names that cannot be passed to libc", () => {
    for (const invalid of ["", ".", "..", "nested/name", "nul\0name"]) {
      expect(() => componentBuffer(invalid)).toThrow("one path component");
    }
  });
});

describe("POSIX directory entry classification", () => {
  it.skipIf(!isPosix)("resolves entries whose directory stream reports no useful type", () => {
    mkdirSync(join(base, "child"));
    writeFileSync(join(base, "note.md"), "content");
    symlinkSync(join(base, "child"), join(base, "linked"));
    const fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      expect(isDirectoryEntryAt(fd, { name: "child", type: "other" })).toBe(true);
      expect(isDirectoryEntryAt(fd, { name: "note.md", type: "other" })).toBe(false);
      expect(isDirectoryEntryAt(fd, { name: "linked", type: "other" })).toBe(false);
      expect(isDirectoryEntryAt(fd, { name: "missing", type: "other" })).toBe(false);
    } finally {
      closeSync(fd);
    }
  });
});

describe("POSIX linked directory resolution", () => {
  it.skipIf(!isPosix)("reports an unresolved linked child as absent", () => {
    withBase((directory) => {
      const missing = join(base, "missing");
      const link = join(base, "linked");
      symlinkSync(missing, link);
      expect(directory.openLinkedChild("linked")).toBeUndefined();
    })
  })
})

describe("POSIX bounded descriptor reads", () => {
  it.skipIf(!isPosix).each([
    ["readOwnedFile", "grow"],
    ["readOwnedFile", "truncate"],
    ["readFileSnapshot", "grow"],
    ["readFileSnapshot", "truncate"],
  ] as const)("%s reads only admitted bytes after %s", (method, mutation) => {
    const file = join(base, "record");
    writeFileSync(file, "head");
    withBase((directory) => {
      const original = fs.fstatSync;
      function measure(fd: number, options?: fs.StatOptions & { bigint?: false }): fs.Stats;
      function measure(fd: number, options: fs.StatOptions & { bigint: true }): fs.BigIntStats;
      function measure(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats;
      function measure(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats {
        const measured = original(fd, options);
        if (mutation === "grow") fs.appendFileSync(file, "tailtail");
        else fs.truncateSync(file, 2);
        return measured;
      }
      const stat = spyOn(fs, "fstatSync").mockImplementationOnce(measure);
      try {
        const result = directory[method]("record", 4);
        expect(stat).toHaveBeenCalledTimes(1);
        expect(result?.content.toString()).toBe(mutation === "grow" ? "head" : "he");
        expect(result?.linkCount).toBe(1);
        expect(fs.statSync(file).size).toBe(mutation === "grow" ? 12 : 2);
      } finally {
        stat.mockRestore();
      }
    });
  });
});

describe("POSIX bounded range reads", () => {
  const whole = { offset: 0, length: 64, maxBytes: 64 };

  it.skipIf(!isPosix)("returns the asked range with the size and version of the whole file", () => {
    writeFileSync(join(base, "record"), "0123456789");
    withBase((directory) => {
      const first = directory.readFileRange("record", { offset: 0, length: 4, maxBytes: 10 });
      const last = directory.readFileRange("record", { offset: 8, length: 4, maxBytes: 10 });
      expect(first?.content.toString()).toBe("0123");
      expect(last?.content.toString()).toBe("89");
      expect(first?.size).toBe(10);
      expect(last?.version).toBe(first?.version ?? "");
      expect(directory.readFileRange("record", { offset: 11, length: 4, maxBytes: 10 })?.content.byteLength).toBe(0);
      expect(directory.readFileRange("absent", whole)).toBeUndefined();
    });
  });

  it.skipIf(!isPosix)("gives another file with the same size and time another version", () => {
    for (const name of ["record", "other"]) {
      writeFileSync(join(base, name), name.padEnd(8));
      utimesSync(join(base, name), 1, 1);
    }
    withBase((directory) => {
      const before = directory.readFileRange("record", whole)?.version;
      renameSync(join(base, "other"), join(base, "record"));
      expect(directory.readFileRange("record", whole)?.version).not.toBe(before);
    });
  });

  it.skipIf(!isPosix)("refuses what is no regular file within the limit, waits for no pipe, and closes every descriptor", async () => {
    writeFileSync(join(base, "large"), "12345");
    mkdirSync(join(base, "folder"));
    symlinkSync(join(base, "large"), join(base, "link"));
    const pipe = bindLibc({ mkfifo: { args: [FFIType.cstring, FFIType.u32], returns: FFIType.i32 } })?.mkfifo(Buffer.from(`${join(base, "pipe")}\0`), 0o600);
    expect(pipe).toBe(0);
    const server = createServer();
    await new Promise<void>((listening) => { server.listen(join(base, "socket"), listening); });
    try {
      withBase((directory) => {
        const open = () => readdirSync("/dev/fd").length;
        const before = open();
        for (const name of ["folder", "pipe", "socket"]) expect(() => directory.readFileRange(name, whole)).toThrow(ContainedPathError);
        expect(() => directory.readFileRange("link", whole)).toThrow(expect.objectContaining({ code: "ELOOP" }));
        expect(() => directory.readFileRange("large", { ...whole, length: 1, maxBytes: 4 })).toThrow(ContainedFileTooLargeError);
        expect(directory.readFileRange("large", whole)?.size).toBe(5);
        expect(open()).toBe(before);
      });
    } finally {
      await new Promise((closed) => { server.close(closed); });
    }
  });

  it.skipIf(!isPosix).each([
    ["grows", (file: string) => { appendFileSync(file, "tail"); }],
    ["shrinks", (file: string) => { fs.truncateSync(file, 2); }],
  ])("refuses a file that %s while it is read", (_change, change) => {
    const file = join(base, "record");
    writeFileSync(file, "head");
    withBase((directory) => {
      const original = fs.fstatSync;
      function measure(fd: number, options?: fs.StatOptions & { bigint?: false }): fs.Stats;
      function measure(fd: number, options: fs.StatOptions & { bigint: true }): fs.BigIntStats;
      function measure(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats;
      function measure(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats {
        const measured = original(fd, options);
        change(file);
        return measured;
      }
      using _stat = spyOn(fs, "fstatSync").mockImplementationOnce(measure);
      expect(() => directory.readFileRange("record", whole)).toThrow(ContainedFileChangedError);
    });
  });
});
