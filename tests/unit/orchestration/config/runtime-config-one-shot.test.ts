import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DEFAULTS } from "../../../../src/orchestration/config/schema/schema.js";
import { AuthProfileManager } from "../../../../src/orchestration/auth/auth-profile-manager.js";
import { temporaryDirectories } from "../../../helpers/directories.js";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { publishedConfigIdentity } from "../../../../src/orchestration/config/config-file.js";
import { Log } from "../../../../src/infra/diagnostics/log.js";
import { heldDirectoryPrototype } from "../../../helpers/contained-directory-spies.js";

const temporaryDirectory = temporaryDirectories();

async function writeConfig(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

describe("one-shot runtime config boundaries", () => {
  test.each([
    ['theme = "cursor"\n', 'theme = "charcoal"\n'],
    ['"theme" = \'cursor\'\r\nshow_thinking = true\r\n', '"theme" = "charcoal"\r\nshow_thinking = true\r\n'],
    ['disabled_modules = [\n  "benchmark", # noisy\n  "development",\n]\nshow_thinking = true\n', 'disabled_modules = ["development"]\nshow_thinking = true\n'],
    ["[profiles]\nwork = { providers = { github_copilot = { monthly_credit_cap = false } } }\n", "[profiles]\nwork = { providers = { github_copilot = { monthly_credit_cap = 0 } } }\n"],
    ['profiles."my work".providers.github_copilot.monthly_credit_cap = false\n', 'profiles."my work".providers.github_copilot.monthly_credit_cap = 0\n'],
  ])("a blocking load and the runtime owner convert every authored form alike: %s", async (source, converted) => {
    const root = temporaryDirectory("config-conversion-");
    const configPath = join(root, "flywheel.toml");
    writeFileSync(configPath, source);
    const { config } = loadConfig(configPath, {}, root);
    expect(readFileSync(configPath, "utf8")).toBe(converted);
    writeFileSync(configPath, source);
    const owner = await createRuntimeConfigOwner({ configPath, userDataRoot: root, env: {}, watch: false });
    expect(owner.snapshot().config).toEqual(config);
    await owner.dispose();
    expect(readFileSync(configPath, "utf8")).toBe(converted);
  });

  test("a current file, and a retired list that is not a list of ids, are not written", async () => {
    const root = temporaryDirectory("config-current-");
    const configPath = join(root, "flywheel.toml");
    for (const source of [
      '# mine\r\ntheme   =   "azure"\ndisabled_modules = [ "mcp",\n "development" ] # off\nenabled_modules = []\n[updates]\nauto_install = true\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = 0\n[profiles.work.roles.chat]\nmodel = "claude-opus-4-6-20260201"\n',
      'disabled_modules = ["benchmark", 1]\n[updates]\nauto_install = true\n',
    ]) {
      writeFileSync(configPath, source);
      const before = publishedConfigIdentity({ configPath });
      await (await createRuntimeConfigOwner({ configPath, userDataRoot: root, env: {}, watch: false })).dispose();
      loadConfig(configPath, {}, root);
      expect(publishedConfigIdentity({ configPath })).toBe(before);
      expect(readFileSync(configPath, "utf8")).toBe(source);
    }
  });

  test("a retired value beside an invalid setting is not rewritten until the setting is corrected", async () => {
    const root = temporaryDirectory("config-invalid-sibling-");
    const configPath = join(root, "flywheel.toml");
    const start = async () => {
      const owner = await createRuntimeConfigOwner({ configPath, userDataRoot: root, env: {}, watch: false });
      await owner.dispose();
      return owner;
    };
    using warning = spyOn(Log.create({ service: "config" }), "warn");

    const malformed = 'theme = "cursor"\nshow_thinking = 123\ndisabled_modules = ["benchmark"]\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = false\n';
    writeFileSync(configPath, malformed);
    expect(() => loadConfig(configPath, {}, root)).toThrow("show_thinking");
    await start();
    expect(readFileSync(configPath, "utf8")).toBe(malformed);

    const unknownModule = 'theme = "cursor"\ndisabled_modules = ["unknown"]\n';
    writeFileSync(configPath, unknownModule);
    expect(loadConfig(configPath, {}, root).config.theme).toBe("charcoal");
    expect((await start()).snapshot().config.theme).toBe("charcoal");
    expect(readFileSync(configPath, "utf8")).toBe(unknownModule);
    expect(warning.mock.calls.filter(([, fields]) => fields?.code === "config-values-unconverted")).toHaveLength(2);

    writeFileSync(configPath, unknownModule.replace("unknown", "mcp"));
    loadConfig(configPath, {}, root);
    expect(readFileSync(configPath, "utf8")).toBe('theme = "charcoal"\ndisabled_modules = ["mcp"]\n');
  });

  test("a blocking load of a file that refuses the rewrite reads the current values, with one warning", () => {
    const root = temporaryDirectory("config-refused-");
    const configPath = join(root, "flywheel.toml");
    const source = 'theme = "cursor"\nshow_thinking = true\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = false\n';
    writeFileSync(configPath, source);
    using _refused = spyOn(heldDirectoryPrototype(), "publishFileBytesThrough").mockReturnValue({ status: "not_applied", error: new Error("publication refused") });
    using warning = spyOn(Log.create({ service: "config" }), "warn");
    for (let start = 0; start < 2; start += 1) expect(loadConfig(configPath, {}, root).config).toMatchObject({ theme: "charcoal", show_thinking: true });
    expect(warning.mock.calls.map(([, fields]) => fields?.code)).toEqual(["config-values-unconverted"]);
    expect(readFileSync(configPath, "utf8")).toBe(source);
  });

  test("AuthProfileManager uses an injected one-shot snapshot instead of disk loading", async () => {
    const root = temporaryDirectory("flywheel-one-shot-auth-");
    const configPath = join(root, "flywheel.toml");
    await writeConfig(configPath, "malformed = [");
    const manager = new AuthProfileManager({
      userDataRoot: root,
      projectRoot: root,
      configPath,
      config: () => CONFIG_DEFAULTS,
    });

    const profile = await manager.resolve();
    expect(profile.id).toBe("default");
    expect(profile.source).toBe("default");
  });
});
