import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findOversizedFiles, SRC_MAX_LINES } from "../../../scripts/check-file-sizes.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

it("reports only code files above the limit, excluding blank lines and comments", () => {
  const root = temporaryDirectory("flywheel-file-size-");
  mkdirSync(join(root, "nested"));
  const file = join(root, "nested", "huge.ts");
  const atLimit = "const x = 1\n".repeat(SRC_MAX_LINES);
  writeFileSync(file, atLimit + "const y = 2\n");
  writeFileSync(join(root, "commented.tsx"), "// why\n/**\n * block\n */\n\n" + atLimit);
  writeFileSync(join(root, "long.md"), "line\n".repeat(SRC_MAX_LINES + 1));

  expect(findOversizedFiles(root, SRC_MAX_LINES)).toEqual([{ file, lines: SRC_MAX_LINES + 1, max: SRC_MAX_LINES }]);
});
