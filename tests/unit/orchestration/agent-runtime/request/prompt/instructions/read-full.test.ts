import { describe, expect, it } from "bun:test";
import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFullSync } from "../../../../../../../src/orchestration/agent-runtime/request/prompt/instructions/read-full.js";
import { temporaryDirectories } from "../../../../../../helpers/directories.js";

const temporary = temporaryDirectories();

function withFile(use: (fd: number) => void): void {
  const file = join(temporary("flywheel-read-full-test-"), "note.md");
  writeFileSync(file, "abcdefghij");
  const fd = openSync(file, constants.O_RDONLY);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

describe("readFullSync", () => {
  it("fills the buffer from the position it is given", () => {
    const buffer = Buffer.alloc(4);

    withFile((fd) => readFullSync(fd, buffer, 3, "note.md"));

    expect(buffer.toString("utf8")).toBe("defg");
  });

  it("reports partial and empty reads at EOF but accepts a zero-length request", () => {
    withFile((fd) => {
      expect(() => readFullSync(fd, Buffer.alloc(10), 6, "note.md")).toThrow("note.md ended after 4 of 10 bytes");
      expect(() => readFullSync(fd, Buffer.alloc(0), 10, "note.md")).not.toThrow();
      expect(() => readFullSync(fd, Buffer.alloc(2), 10, "note.md")).toThrow("note.md ended after 0 of 2 bytes");
    });
  });
});
