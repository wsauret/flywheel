import { beforeEach, describe, expect, test } from "bun:test";
import { CONTAINMENT_REFUSAL } from "../../../../../helpers/containment-refusal.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { POSIX_FILE_MODES } from "../../../../../helpers/posix-modes.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveFullOutput } from "../../../../../../src/orchestration/agent-runtime/tools/results/output-breadcrumb.js";
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js";

describe("saveFullOutput", () => {
  let projectRoot: string;
  const temporaryDirectory = temporaryDirectories();

  beforeEach(() => {
    projectRoot = temporaryDirectory("flywheel-breadcrumb-");
  });

  const sessionDir = (sessionId: string): string => join(projectRoot, ".flywheel", "agent-outputs", sessionId);

  test("writes redacted content to a per-session, per-tool, owner-only file", async () => {
    const secret = ["sk", "proj", "aB3".repeat(12)].join("-");
    const content = `match-1\nAPI_KEY=${secret}\ntail\n`;

    const path = await saveFullOutput(content, "search", projectStateDir(projectRoot), "session-abc");

    if (path === null) throw new Error("output breadcrumb was not written");
    expect(readFileSync(path, "utf8")).toBe("match-1\nAPI_KEY=[redacted secret]\ntail\n");
    if (POSIX_FILE_MODES) expect(statSync(path).mode & 0o777).toBe(0o600);
    const files = readdirSync(sessionDir("session-abc"));
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^search_.*\.txt$/);
  });

  test("sanitizes tool names that contain unsafe path characters", async () => {
    const path = await saveFullOutput("x", "weird/tool name", projectStateDir(projectRoot), "s1");
    expect(path).toMatch(/weird_tool_name_/);
    expect(readdirSync(sessionDir("s1")).length).toBe(1);
  });

  test.each(["", ".", "..", "a/b", "with\0nul"])("throws for the session id %j, which is not one path component", async (rejected) => {
    await expect(saveFullOutput("x", "search", projectStateDir(projectRoot), rejected)).rejects.toThrow("one path component");
    expect(existsSync(join(projectRoot, ".flywheel"))).toBe(false);
  });

  test("throws and writes nothing outside the project when a tree component is a symlink", async () => {
    const outside = temporaryDirectory("flywheel-breadcrumb-outside-");
    mkdirSync(join(projectRoot, ".flywheel"));
    symlinkSync(outside, join(projectRoot, ".flywheel", "agent-outputs"));

    await expect(saveFullOutput("x", "search", projectStateDir(projectRoot), "s-link")).rejects.toThrow(CONTAINMENT_REFUSAL);
    expect(readdirSync(outside)).toEqual([]);
  });

  // A read-only mode is what makes the root unwritable here, and Windows does
  // not enforce directory modes: the write succeeds there, so this case can only
  // state its premise on POSIX.
  test.skipIf(process.platform === "win32")("returns null when the machine refuses the write", async () => {
    // An unwritable project root is the recoverable class: the tool call still
    // owns its truncated answer, so only the breadcrumb gives way.
    writeFileSync(join(projectRoot, "keep.txt"), "keep");
    chmodSync(projectRoot, 0o500);

    try {
      expect(await saveFullOutput("x", "search", projectStateDir(projectRoot), "s-full")).toBeNull();
    } finally {
      chmodSync(projectRoot, 0o700);
    }
  });
});
