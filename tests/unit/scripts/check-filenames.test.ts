import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findNonKebabFiles } from "../../../scripts/check-filenames.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

it("reports non-kebab stems recursively and strips compound extensions", () => {
  const root = temporaryDirectory("flywheel-filenames-");
  const sub = join(root, "nested");
  mkdirSync(sub);
  const snake = join(root, "my_module.ts");
  const mixed = join(sub, "BadName.tsx");
  writeFileSync(snake, "");
  writeFileSync(mixed, "");
  writeFileSync(join(root, "event-bus.ts"), "");
  writeFileSync(join(root, "tabs-bar.tsx"), "");
  writeFileSync(join(root, "vendor.d.ts"), "");
  writeFileSync(join(root, "thing.test.ts"), "");

  expect(findNonKebabFiles(root)).toEqual([
    { file: snake, base: "my_module" },
    { file: mixed, base: "BadName" },
  ]);
});
