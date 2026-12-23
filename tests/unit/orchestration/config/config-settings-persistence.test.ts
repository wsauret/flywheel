import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { POSIX_FAILURE_STAGING } from "../../../helpers/posix-failure-staging.js";
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { DEFAULT_MODULE_IDS } from "../../../../src/protocol/runtime/module-ids.js";
import { ConfigWriteError, migrateLegacyModelSpellings, patchProfileBoolean, patchProfileProviderSetting, seedConfigDefaults, setAuthProjectProfile, updateDefinedSetting } from "../../../../src/orchestration/config/writer.js";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { MIN_PROACTIVE_COMPACTION_THRESHOLD, profileBooleanSettingDefinition } from "../../../../src/orchestration/config/schema/setting-definitions.js";

async function withConfig(source: string, run: (path: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-settings-"));
  try {
    const path = join(dir, "flywheel.toml");
    await writeFile(path, source);
    await run(path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Resets the Settings modal's values through the runtime config owner, the
 *  one production reset path. */
async function resetSettings(configPath: string): Promise<void> {
  const owner = await createRuntimeConfigOwner({ configPath, env: {}, watch: false });
  try {
    expect((await owner.resetSettings("personal")).ok).toBe(true);
  } finally {
    await owner.dispose();
  }
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("config settings persistence", () => {
  test.each([
    ["two catalog models serve its former wire", "deepseek-v4-flash", new Map<string, string[]>([["deepseek-v4-flash-0420", ["deepseek-v4-flash"]], ["deepseek-v4.1-flash-1017", ["deepseek-v4-flash"]]])],
    // A model that no signed-in account lists arrives without wires, and it still names the pin.
    ["it is itself a catalog model that another model's wire spells", "deepseek-v4-pro", new Map<string, string[]>([["deepseek-v4-pro-0813", ["deepseek-v4-pro"]], ["deepseek-v4-pro", []]])],
  ])("leaves a pin alone when %s", async (_name, model, catalog) => {
    const source = `[profiles.work.roles.chat]\nmodel = "${model}"\n`;
    await withConfig(source, async (path) => {
      expect(await migrateLegacyModelSpellings({ configPath: path }, catalog)).toEqual({ ok: true, rewritten: false });
      expect(await readFile(path, "utf8")).toBe(source);
    });
  });

  test("converts OpenCode Go pins saved under a free wire to the model that now owns the wire", async () => {
    const source = '[profiles.work.roles.chat]\nmodel = "beam-free"\n\n[profiles.work.roles.reviewer]\nmodel = "minimax-m3.1-flash-free"\n\n[profiles.work.roles.explorer]\nmodel = "space-bunny"\n';
    const catalog = new Map([
      ["beam-1.0-501b-a23b", ["beam-free"]],
      ["minimax-m3.1-flash", ["minimax-m3.1-flash", "minimax-m3.1-flash-free"]],
      ["space-bunny", ["space-bunny"]],
    ]);
    await withConfig(source, async (path) => {
      expect(await migrateLegacyModelSpellings({ configPath: path }, catalog)).toEqual({ ok: true, rewritten: true });
      const converted = await readFile(path, "utf8");
      expect(converted).toBe(source.replace("beam-free", "beam-1.0-501b-a23b").replace("minimax-m3.1-flash-free", "minimax-m3.1-flash"));
      expect(await migrateLegacyModelSpellings({ configPath: path }, catalog)).toEqual({ ok: true, rewritten: false });
      expect(await readFile(path, "utf8")).toBe(converted);
    });
  });

  test("appends an absent setting without changing multiline string bytes", async () => {
    const source = 'notes = """before \\"""\ntheme = "inside"\nafter"""\n';
    await withConfig(source, async (path) => {
      expect(updateDefinedSetting("theme", "aura", { configPath: path })).toEqual({ ok: true });
      expect(await readFile(path, "utf8")).toBe(`${source}theme = "aura"\n`);
    });
  });

  test("resets modal-owned config values without changing roles", async () => {
    await withConfig('theme = "aura"\nshow_thinking = true\ndiff_colors = "standard"\nproactive_compaction_threshold = 400000\nunrecognized = ["kept"]\n\n[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n\n[updates]\nauto_install = false\n\n[web_search]\nprovider = "exa"\n', async (path) => {
      expect(updateDefinedSetting("writeSyntaxTheme", "vesper", { configPath: path })).toEqual({ ok: true });
      expect(await readFile(path, "utf8")).toContain('write_syntax_theme = "vesper"');
      expect(loadConfig(path, {}).config.write_syntax_theme).toBe("vesper");
      await resetSettings(path);

      const text = await readFile(path, "utf8");
      const config = loadConfig(path, {}).config;
      expect(config.theme).toBe("flywheel");
      expect(config.write_syntax_theme).toBe("nord");
      expect(config.show_thinking).toBe(false);
      expect(config.diff_colors).toBe("theme");
      expect(config.proactive_compaction_threshold).toBe(500_000);
      expect(config.web_search.provider).toBe("chatgpt");
      expect(text).toContain('[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"');
      expect(text).toContain('unrecognized = ["kept"]');
      expect(text).toContain("auto_install = false");
    });
  });

  test("persists proactive compaction threshold as a bare TOML root number before sections", async () => {
    await withConfig('[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n', async (path) => {
      expect(updateDefinedSetting("proactiveCompactionThreshold", 300_000, { configPath: path })).toEqual({ ok: true });

      const text = await readFile(path, "utf8");
      expect(text).toContain("proactive_compaction_threshold = 300000");
      expect(text).not.toContain('proactive_compaction_threshold = "300000"');
      expect(text.indexOf("proactive_compaction_threshold = 300000")).toBeLessThan(text.indexOf("[profiles.personal.roles.chat]"));
      expect(loadConfig(path, {}).config.proactive_compaction_threshold).toBe(300_000);
    });
  });

  test("rejects a below-floor threshold without writing or exposing secrets in the typed error", async () => {
    const source = 'proactive_compaction_threshold = 270000\n[providers.anthropic]\napi_key = "sk-ant-secret-value"\n';
    await withConfig(source, async (path) => {
      // The runtime write reaches us from a live TUI handler, so an invalid value
      // is a typed failure value -- not a throw into the reactive handler -- and
      // the failed write leaves the file untouched.
      const result = updateDefinedSetting("proactiveCompactionThreshold", MIN_PROACTIVE_COMPACTION_THRESHOLD - 1, { configPath: path })
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected a failed write")
      expect(result.error).toBeInstanceOf(ConfigWriteError)
      expect(result.error._tag).toBe("ConfigWriteError")
      expect(result.error.message).toContain("proactive_compaction_threshold")
      expect(result.error.message).not.toContain("sk-ant-secret-value")
      expect(await readFile(path, "utf8")).toBe(source)
    })
  })

  test("patches profile caps without disturbing comments, attribution, or roles", () => {
    const source = "# account\n[profiles.work]\ngit_ai_attribution = true # keep\n\n[profiles.work.roles.review]\nmodel = \"gpt-5.4-mini\"\n";
    const patched = patchProfileProviderSetting(source, "work", "github_copilot", "monthly_credit_cap", 0);
    expect(patched).toContain("# account");
    expect(patched).toContain("git_ai_attribution = true # keep");
    expect(patched).toContain('[profiles.work.roles.review]\nmodel = "gpt-5.4-mini"');
    expect(Bun.TOML.parse(patched)).toMatchObject({ profiles: { work: { providers: { github_copilot: { monthly_credit_cap: 0 } } } } });
  });

  test("persists profile Git AI attribution without disturbing role overlays", async () => {
    const source = '[profiles."work profile".roles.review]\nmodel = "gpt-5.4-mini"\n';
    const enabled = patchProfileBoolean(source, "work profile", profileBooleanSettingDefinition("gitAiAttribution"), true);

    expect(enabled).toContain('[profiles."work profile"]\ngit_ai_attribution = true');
    expect(enabled).toContain('[profiles."work profile".roles.review]\nmodel = "gpt-5.4-mini"');
    expect(Bun.TOML.parse(enabled)).toMatchObject({ profiles: { "work profile": { git_ai_attribution: true, roles: { review: { model: "gpt-5.4-mini" } } } } });

    const disabled = patchProfileBoolean(enabled, "work profile", profileBooleanSettingDefinition("gitAiAttribution"), false);
    expect(disabled).toBe(source);
  });

  test("prunes only an otherwise-empty profile overlay when attribution is disabled", () => {
    expect(patchProfileBoolean("[profiles.work]\ngit_ai_attribution = true\n", "work", profileBooleanSettingDefinition("gitAiAttribution"), false)).toBe("");
    expect(patchProfileBoolean("[profiles.other]\ngit_ai_attribution = true\n", "work", profileBooleanSettingDefinition("gitAiAttribution"), false)).toBe("[profiles.other]\ngit_ai_attribution = true\n");
  });

  // An account from before v0.1.0 can still hold every one of these.
  test("ignores settings of earlier releases with one warning each, and keeps their bytes through a write", async () => {
    const source = [
      "summarize_compaction = true",
      'intro_hints_seen_version = "0.0.9"',
      'openai_auth = "chatgpt"',
      'openai_email = "person@example.com"',
      'modules = ["skills"]',
      'capability_modules = ["skills"]',
      'features = ["skills"]',
      "",
      "[self_improvement]",
      "enabled = false",
      "",
      "[queue]",
      "max_steps = 7",
      "",
      "[roles.chat]",
      'model = "gpt-5.5"',
      "",
      "[model_efforts]",
      '"gpt-5.5" = "high"',
      "",
      "[providers.github_copilot]",
      "monthly_credit_cap = 1200",
      "",
      "[profiles.work]",
      "allow_google_antigravity = true",
      "",
      "[profiles.work.roles.step-agent]",
      'model = "gpt-5.5"',
      "",
      '[profiles.work.roles."brief.fly.implement"]',
      'model = "gpt-5.5"',
      "",
      "[profiles.work.roles.chat]",
      'model = "gpt-5.4-mini"',
      'provider = "openai_api"',
      "",
    ].join("\n");
    await withConfig(source, async (path) => {
      const { config, warnings, moduleError } = loadConfig(path, {});
      expect(moduleError).toBeUndefined();
      expect(warnings.filter((warning) => warning.startsWith("Pruned unknown role"))).toEqual([expect.stringContaining("step-agent, brief.fly.implement")]);
      expect(warnings.flatMap((warning) => /^WARNING: Unrecognized config key "([^"]+)"/.exec(warning)?.[1] ?? []).toSorted()).toEqual([
        "capability_modules", "features", "intro_hints_seen_version", "model_efforts", "modules", "openai_auth", "openai_email",
        "profiles.work.allow_google_antigravity", "profiles.work.roles.chat.provider", "providers", "queue", "roles", "self_improvement", "summarize_compaction",
      ]);
      expect(config.modules).toEqual(DEFAULT_MODULE_IDS);
      expect(config.workflow.max_attempts).toBe(50);
      expect(config.profiles.work).toMatchObject({ roles: { chat: { model: "gpt-5.4-mini" } }, providers: {} });
      expect(updateDefinedSetting("showThinking", true, { configPath: path })).toEqual({ ok: true });
      expect((await readFile(path, "utf8")).replace("show_thinking = true\n", "")).toBe(source);
    });
  });

  test("preserves authored TOML forms when updating a semantic setting", async () => {
    const fixtures = [
      ['web_search.provider = "chatgpt" # choice\nshow_thinking = true\n', 'web_search.provider = "exa" # choice\nshow_thinking = true\n'],
      ['web_search = { provider = "chatgpt", timeout = 7 }\n', 'web_search = { provider = "exa", timeout = 7 }\n'],
      ['["web_search"]\n\'provider\' = "chatgpt"\n', '["web_search"]\n\'provider\' = "exa"\n'],
    ] as const;
    for (const [source, expected] of fixtures) {
      await withConfig(source, async (path) => {
        expect(updateDefinedSetting("webSearchProvider", "exa", { configPath: path })).toEqual({ ok: true });
        expect(await readFile(path, "utf8")).toBe(expected);
      });
    }
  });


  test("refuses competing semantic authorities without writing", async () => {
    const source = 'web_search.provider = "exa"\n\n[web_search]\nprovider = "chatgpt"\n';
    await withConfig(source, async (path) => {
      expect(updateDefinedSetting("webSearchProvider", "exa", { configPath: path }).ok).toBe(false);
      expect(await readFile(path, "utf8")).toBe(source);
    });
  });


  test.skipIf(!POSIX_FAILURE_STAGING)("fsyncs the config directory after rename", async () => {
    const fs = await import("node:fs")
    await withConfig('[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n', async (path) => {
      const original = fs.fsyncSync
      let syncedDirectory = false
      const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (fs.fstatSync(fd).isDirectory()) syncedDirectory = true
        return original(fd)
      })
      try {
        expect(updateDefinedSetting("showThinking", false, { configPath: path })).toEqual({ ok: true })
        expect(syncedDirectory).toBe(true)
      } finally {
        fsync.mockRestore()
      }
    })
  })

  test("composes settings from an empty file and retains the zero threshold opt-out", async () => {
    await withConfig("", async (path) => {
      expect(updateDefinedSetting("showThinking", false, { configPath: path })).toEqual({ ok: true });
      expect(updateDefinedSetting("diffColors", "standard", { configPath: path })).toEqual({ ok: true });
      expect(updateDefinedSetting("proactiveCompactionThreshold", 0, { configPath: path })).toEqual({ ok: true });

      const text = await readFile(path, "utf8");
      expect(text).toContain("show_thinking = false");
      expect(text).toContain('diff_colors = "standard"');
      expect(text).toContain("proactive_compaction_threshold = 0");

      const config = loadConfig(path, {}).config;
      expect(config.show_thinking).toBe(false);
      expect(config.diff_colors).toBe("standard");
      expect(config.proactive_compaction_threshold).toBe(0);
    });
  });

  test("loads and writes a config that still assigns the removed compaction roles without a warning", async () => {
    await withConfig('[profiles.work.roles.compactor]\nmodel = "gpt-5.4-mini"\n\n[profiles.work.roles.summarizer]\nmodel = "gpt-5.4-mini"\n', async (path) => {
      const { config, warnings } = loadConfig(path, {});
      expect(warnings).toEqual([]);
      expect(config.profiles.work?.roles).toEqual({});
      expect(updateDefinedSetting("showThinking", true, { configPath: path })).toEqual({ ok: true });
      expect(loadConfig(path, {}).warnings).toEqual([]);
    });
  });

  test("persists updates.auto_install in one section and preserves an explicit false when seeding", async () => {
    await withConfig('show_thinking = true\n\n[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n', async (path) => {
      expect(updateDefinedSetting("autoInstall", false, { configPath: path })).toEqual({ ok: true });

      const text = await readFile(path, "utf8");
      expect(text).toContain("[updates]\nauto_install = false");
      expect(text).not.toContain('auto_install = "false"');
      expect(occurrences(text, "[updates]")).toBe(1);
      expect(loadConfig(path, {}).config.updates.auto_install).toBe(false);

      expect(seedConfigDefaults({ configPath: path })).toEqual({ ok: true });
      expect(occurrences(await readFile(path, "utf8"), "auto_install")).toBe(1);
      expect(loadConfig(path, {}).config.updates.auto_install).toBe(false);

      expect(updateDefinedSetting("autoInstall", true, { configPath: path })).toEqual({ ok: true });
      expect(occurrences(await readFile(path, "utf8"), "[updates]")).toBe(1);
      expect(loadConfig(path, {}).config.updates.auto_install).toBe(true);
    });
  });

  test("seeds updates.auto_install as true in an empty file", async () => {
    await withConfig("", async (path) => {
      expect(loadConfig(path, {}).config.updates.auto_install).toBe(true);
      expect(seedConfigDefaults({ configPath: path })).toEqual({ ok: true });
      expect(await readFile(path, "utf8")).toContain("[updates]\nauto_install = true");
      expect(loadConfig(path, {}).config.updates.auto_install).toBe(true);
    });
  });

});

describe("auth project profile persistence", () => {
  test("round-trips quoted and escaped project roots across repeated writes and renames", async () => {
    await withConfig("", async (path) => {
      const projectRoot = 'C:\\work\\project "quoted"';
      expect(setAuthProjectProfile(projectRoot, "stable-id", undefined, { configPath: path })).toEqual({ ok: true });
      expect(setAuthProjectProfile(projectRoot, "stable-id", "stable-id", { configPath: path })).toEqual({ ok: true });

      const parsed = Bun.TOML.parse(await readFile(path, "utf8"));
      expect(parsed).toEqual({ auth: { project_profiles: { [projectRoot]: "stable-id" } } });
    });
  });
});


describe("the commit point of a settings write", () => {
  test.skipIf(!POSIX_FAILURE_STAGING)("reports a committed change whose durability failed, and leaves the new text in the file", async () => {
    const fs = await import("node:fs")
    await withConfig("show_thinking = true\n", async (path) => {
      const original = fs.fsyncSync
      // The one sync that fails is the publication's own: the directory is
      // synced while the file already holds the new text, so the rename landed
      // and the change is visible. Later syncs of the lock protocol succeed, so
      // this case is the durability gap alone.
      let failed = false
      const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const published = fs.fstatSync(fd).isDirectory() && fs.readFileSync(path, "utf8").includes("show_thinking = false")
        if (published && !failed) {
          failed = true
          throw new Error("directory sync boom")
        }
        return original(fd)
      })
      try {
        const result = updateDefinedSetting("showThinking", false, { configPath: path })
        expect(result.ok).toBe(true)
        if (!result.ok) throw new Error("expected a committed write")
        expect(result.durabilityError?.message).toContain("directory sync boom")
      } finally {
        fsync.mockRestore()
      }
      expect(await readFile(path, "utf8")).toContain("show_thinking = false")
      expect(loadConfig(path, {}).config.show_thinking).toBe(false)
    })
  })
})

describe("the private config boundary", () => {
  const originalUmask = process.umask(0o022);

  afterEach(() => {
    process.umask(originalUmask);
  });

  for (const umask of [0o000, 0o022]) {
    test(`writes the config 0600 inside a 0700 directory under umask ${umask.toString(8).padStart(3, "0")}`, async () => {
      const home = await mkdtemp(join(tmpdir(), "flywheel-config-modes-"));
      try {
        process.umask(umask);
        const userDataRoot = join(home, ".flywheel");
        expect(seedConfigDefaults({ userDataRoot })).toEqual({ ok: true });

        if (POSIX_FILE_MODES) expect(statSync(userDataRoot).mode & 0o777).toBe(0o700);
        if (POSIX_FILE_MODES) expect(statSync(join(userDataRoot, "flywheel.toml")).mode & 0o777).toBe(0o600);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  }

  test("refuses a config file that is a symlink, and writes nothing through it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flywheel-config-link-"));
    try {
      const outside = join(dir, "outside.toml");
      writeFileSync(outside, "show_thinking = true\n");
      const configPath = join(dir, "flywheel.toml");
      symlinkSync(outside, configPath);

      const result = updateDefinedSetting("showThinking", false, { configPath });
      expect(result.ok).toBe(false);
      expect(await readFile(outside, "utf8")).toBe("show_thinking = true\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses a config directory that is a symlink, and writes nothing through it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flywheel-config-dir-link-"));
    try {
      const outside = join(dir, "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(dir, "linked"));

      const result = updateDefinedSetting("showThinking", false, { configPath: join(dir, "linked", "flywheel.toml") });
      expect(result.ok).toBe(false);
      expect(await readFile(join(outside, "flywheel.toml"), "utf8").catch(() => "absent")).toBe("absent");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
