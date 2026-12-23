import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveModelAssignment } from "../../../../src/orchestration/config/models/model-selection.js";

import { roleSlot } from "../../../../src/orchestration/config/models/role-selection.js";
import { CONFIG_DEFAULTS } from "../../../../src/orchestration/config/schema/schema.js";
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js";
import { NO_CREDENTIALS, USER_DATA_ROOT } from "./_config-models-fixtures.js";

/** Saving writes only the named config file; the account and credential deps stay inert. */
function saveDeps(configPath: string, profileId: string) {
  return {
    configPath,
    authProfileId: () => profileId,
    userDataRoot: USER_DATA_ROOT,
    authDirectory: () => NO_CREDENTIALS,
    resolveKey: async () => undefined,
    moduleSelection: () => composeFirstPartyModules(),
    config: CONFIG_DEFAULTS,
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-model-assignment-save-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("saveModelAssignment", () => {
  test("adds an effort to an authored section", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "flywheel.toml"), `[profiles.work.roles.chat]\nmodel = "gpt-5.5"\n`);

      await expect(saveModelAssignment(
        roleSlot("chat"),
        { model: "gpt-5.5", effort: "low" },
        { kind: "value", value: { model: "gpt-5.5", effort: null } },
        saveDeps(join(dir, "flywheel.toml"), "work"),
      )).resolves.toBeUndefined();

      const text = await readFile(join(dir, "flywheel.toml"), "utf8");
      expect(text).toContain("[profiles.work.roles.chat]");
      expect(text).toContain('model = "gpt-5.5"');
      expect(text).toContain('effort = "low"');
    });
  });

  test("saves and clears a pair without listings or changes to another profile", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const personal = '[profiles.personal.roles.chat]\nmodel = "gpt-5.5"\n';
      await writeFile(configPath, personal);
      const options = saveDeps(configPath, "work");
      const pair = { model: "gpt-5-mini", effort: "low" } as const;

      await saveModelAssignment(roleSlot("chat"), pair, { kind: "absent" }, options);
      expect(Bun.TOML.parse(await readFile(configPath, "utf8"))).toMatchObject({ profiles: { work: { roles: { chat: pair } } } });

      await saveModelAssignment(roleSlot("chat"), { model: null, effort: null }, { kind: "value", value: pair }, options);
      const text = await readFile(configPath, "utf8");
      expect(text).toContain(personal);
      expect(text).not.toContain("[profiles.work.roles.chat]");
    });
  });

  test("updates and clears a quoted legacy profile without duplicating its section", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const profileId = 'legacy"profile';
      const options = saveDeps(configPath, profileId);
      const header = '[profiles."legacy\\"profile".roles.chat]';
      await writeFile(configPath, "");

      await saveModelAssignment(roleSlot("chat"), { model: "gpt-5.5", effort: "low" }, { kind: "absent" }, options);
      await saveModelAssignment(roleSlot("chat"), { model: "gpt-5-mini", effort: "high" }, { kind: "value", value: { model: "gpt-5.5", effort: "low" } }, options);

      const updated = await readFile(configPath, "utf8");
      expect(updated.split(header)).toHaveLength(2);
      expect(updated).toContain('model = "gpt-5-mini"');
      expect(updated).not.toContain('model = "gpt-5.5"');

      await saveModelAssignment(roleSlot("chat"), { effort: "medium" }, { kind: "value", value: { model: "gpt-5-mini", effort: "high" } }, options);
      expect(await readFile(configPath, "utf8")).toContain('effort = "medium"');

      await saveModelAssignment(roleSlot("chat"), { model: null, effort: null }, { kind: "value", value: { model: "gpt-5-mini", effort: "medium" } }, options);
      expect(await readFile(configPath, "utf8")).not.toContain(header);
    });
  });

  const optionsOnly = { profiles: { work: { roles: { chat: { provider_options: { openai: { text_verbosity: "low" } } } } } } };
  test.each([
    ["a table", '[profiles.work.roles.chat.provider_options.openai]\ntext_verbosity = "low"\n'],
    ["an inline table", '[profiles.work.roles]\nchat = { provider_options = { openai = { text_verbosity = "low" } } }\n'],
    ["dotted keys", '[profiles.work]\nroles.chat.provider_options.openai.text_verbosity = "low"\n'],
  ])("switching Fast on and off keeps provider options written as %s, and a cleared model removes them", async (_syntax, authored) => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const options = saveDeps(configPath, "work");
      const read = async () => Bun.TOML.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, authored);

      await saveModelAssignment(roleSlot("chat"), { speed: "fast" }, { kind: "absent" }, options);
      expect(await read()).toMatchObject({ profiles: { work: { roles: { chat: { speed: "fast", ...optionsOnly.profiles.work.roles.chat } } } } });

      await saveModelAssignment(roleSlot("chat"), { speed: null }, { kind: "value", value: { model: null, effort: null, speed: "fast" } }, options);
      expect(await read()).toEqual(optionsOnly);

      await saveModelAssignment(roleSlot("chat"), { model: null, effort: null, speed: null }, { kind: "absent" }, options);
      expect(await readFile(configPath, "utf8")).not.toContain("text_verbosity");
    });
  });

  test("switching Fast off leaves no entry for a role that held only a speed", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const options = saveDeps(configPath, "work");
      await writeFile(configPath, "");

      await saveModelAssignment(roleSlot("chat"), { speed: "fast" }, { kind: "absent" }, options);
      expect(await readFile(configPath, "utf8")).toContain('speed = "fast"');

      await saveModelAssignment(roleSlot("chat"), { speed: null }, { kind: "value", value: { model: null, effort: null, speed: "fast" } }, options);
      expect(await readFile(configPath, "utf8")).not.toContain("roles.chat");
    });
  });
});
