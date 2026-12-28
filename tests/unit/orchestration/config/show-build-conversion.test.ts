import { expect, it, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withCurrentValues } from "../../../../src/orchestration/config/conversion/retired-config-tables.js";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

/** The file as v0.1.7 wrote it: Show build in the table of each project where the person changed it. */
const RELEASED_CONFIG = `# mine
theme = "aura" # kept

[projects."/work/a"]
show_build = false

[projects."/work/b"] # sweeps
auto_delete_session_days = 30
show_build = true

[updates]
auto_install = false
`;

function releasedConfig(): string {
  const configPath = join(temporaryDirectory("config-show-build-"), "flywheel.toml");
  writeFileSync(configPath, RELEASED_CONFIG);
  return configPath;
}

it("turns Show build on for all projects when any project had it on, once, and keeps every other byte", async () => {
  const configPath = releasedConfig();
  const converted = `# mine
theme = "aura" # kept


show_build = true
[projects."/work/b"] # sweeps
auto_delete_session_days = 30

[updates]
auto_install = false
`;
  for (let reload = 0; reload < 2; reload++) {
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} });
    try {
      expect(owner.snapshot().config.show_build).toBe(true);
      expect(owner.snapshot().config.projects).toEqual({ "/work/b": expect.objectContaining({ auto_delete_session_days: 30 }) });
      expect(owner.snapshot().warnings).toEqual([]);
    } finally {
      await owner.dispose();
    }
    expect(readFileSync(configPath, "utf8")).toBe(converted);
  }
});

it("a person who turns the setting off after the conversion keeps it off, also when v0.1.7 turns on a project later", async () => {
  const configPath = releasedConfig();
  const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} });
  try {
    expect((await owner.mutate("showBuild", true, false)).ok).toBe(true);
    writeFileSync(configPath, `${readFileSync(configPath, "utf8")}\n[projects."/work/a"]\nshow_build = true\n`);
    expect((await owner.refresh()).config.show_build).toBe(false);
  } finally {
    await owner.dispose();
  }
  expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({
    theme: "aura", show_build: false, projects: { "/work/b": { auto_delete_session_days: 30 } }, updates: { auto_install: false },
  });
});

test.each([
  ["off everywhere", '[projects."/a"]\nshow_build = false\n', ""],
  ["the only setting", '[projects."/a"]\nshow_build = true\n', "show_build = true\n"],
  ["dotted keys", '[projects]\n"/a".show_build = true\n"/b".auto_delete_session_days = 9\n', 'show_build = true\n[projects]\n"/b".auto_delete_session_days = 9\n'],
  ["an inline table", 'projects = { "/a" = { show_build = true, auto_delete_session_days = 9 } }\n', 'projects = { "/a" = { auto_delete_session_days = 9 } }\nshow_build = true\n'],
  // The reader names a value that no release wrote, so it stays for the person to correct.
  ["a value of another type", '[projects."/a"]\nshow_build = "yes"\n', '[projects."/a"]\nshow_build = "yes"\n'],
])("converts %s", (_authoredAs, released, current) => {
  expect(withCurrentValues(released)).toBe(current);
  expect(withCurrentValues(current)).toBe(current);
});
