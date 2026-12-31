import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Log } from "../../../../src/infra/diagnostics/log.js";
import { temporaryDirectories } from "../../../helpers/directories.js";
import { installCustomProviders } from "../../../helpers/custom-providers.js";
import { publishCustomProvidersFromConfig } from "../../../../src/orchestration/config/custom-providers.js";
import { CONFIG_VALUE_ABSENT, createRuntimeConfigOwner, type RuntimeConfigOwnerOptions } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { ConfigPublicationError, publishedConfigIdentity, withConfigOwnership } from "../../../../src/orchestration/config/config-file.js";
import { startModulePolicy } from "../../../../src/orchestration/config/policy/module-policy.js";
import { DEFAULT_MODULE_IDS } from "../../../../src/protocol/runtime/module-ids.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

// Custom providers publish into a process-wide registry that every module
// composition in this process reads; a test that publishes clears it, so
// the compositions other files compose stay the shipped catalog.
afterEach(() => { installCustomProviders([]); });

const temporaryDirectory = temporaryDirectories();

function fixture() {
  const root = temporaryDirectory("runtime-config-owner-");
  mkdirSync(join(root, ".flywheel"));
  return { root, configPath: join(root, ".flywheel", "flywheel.toml") };
}

describe("RuntimeConfigOwner", () => {
  it("rewrites retired values once, before the first publication and after an external edit", async () => {
    const test = fixture();
    const retired = '# mine\ntheme = "cursor" # chosen\ndisabled_modules = ["benchmark", "mcp"]\n\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = false # off\n';
    const current = '# mine\ntheme = "charcoal" # chosen\ndisabled_modules = ["development", "mcp"]\n\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = 0 # off\n';
    writeFileSync(test.configPath, retired);
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, env: {}, watch: false });
    try {
      expect(readFileSync(test.configPath, "utf8")).toBe(current);
      const first = owner.snapshot();
      expect(first.status.kind).toBe("valid");
      expect(first.warnings).toEqual([]);
      expect(first.config.theme).toBe("charcoal");
      expect(DEFAULT_MODULE_IDS.filter((id) => !first.config.modules.includes(id))).toEqual(["development", "mcp"]);
      expect(first.config.profiles.work?.providers.github_copilot?.monthly_credit_cap).toBe(0);

      const converted = publishedConfigIdentity({ configPath: test.configPath });
      await owner.refresh();
      await (await createRuntimeConfigOwner({ configPath: test.configPath, env: {}, watch: false })).dispose();
      expect(publishedConfigIdentity({ configPath: test.configPath })).toBe(converted);

      writeFileSync(test.configPath, retired);
      await owner.refresh();
      expect(readFileSync(test.configPath, "utf8")).toBe(current);
      expect(owner.snapshot()).toBe(first);
    } finally { await owner.dispose(); }
  });

  it.each(["write", "lock"] as const)("reads the current values of a file that cannot be rewritten, with one warning (%s fails)", async (failing) => {
    const test = fixture();
    const source = `show_thinking = true\ntheme = "cursor" # ${failing}\ndisabled_modules = ["benchmark"]\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = false\n`;
    writeFileSync(test.configPath, source);
    using warning = spyOn(Log.create({ service: "config" }), "warn");
    const owner = await createRuntimeConfigOwner({
      configPath: test.configPath, env: {}, watch: false,
      withOwnership: (location, use) => {
        if (failing === "lock") throw new Error("injected lock failure");
        return withConfigOwnership(location, (ownership) => use({ ...ownership, write: () => { throw new ConfigPublicationError("not-applied"); } }));
      },
    });
    try {
      expect(owner.snapshot()).toMatchObject({ status: { kind: "valid" }, config: { show_thinking: true, theme: "charcoal", profiles: { work: { providers: { github_copilot: { monthly_credit_cap: 0 } } } } } });
      expect(DEFAULT_MODULE_IDS.filter((id) => !owner.snapshot().config.modules.includes(id))).toEqual(["development"]);
      const { policy, dispose } = await startModulePolicy({ configPath: test.configPath }, owner);
      expect(policy.state()).toMatchObject({ moduleIds: owner.snapshot().config.modules });
      expect(policy.state().error).toBeUndefined();
      await dispose();
      await owner.refresh();
      expect(warning.mock.calls.map(([, fields]) => fields?.code)).toEqual(["config-values-unconverted"]);
      expect(readFileSync(test.configPath, "utf8")).toBe(source);
    } finally { await owner.dispose(); }
  });

  it("awaits a held conversion lock without exposing an initial snapshot", async () => {
    const test = fixture();
    writeFileSync(test.configPath, 'theme = "cursor"\n');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let exposed = false;
    const pending = createRuntimeConfigOwner({
      configPath: test.configPath, env: {}, watch: false,
      withOwnership: async (location, use) => {
        entered.resolve();
        await release.promise;
        return withConfigOwnership(location, use);
      },
    }).then((owner) => { exposed = true; return owner; });
    await entered.promise;
    expect(exposed).toBe(false);
    expect(readFileSync(test.configPath, "utf8")).toBe('theme = "cursor"\n');
    const unrelated = await createRuntimeConfigOwner({ configPath: join(test.root, "other.toml"), watch: false });
    await unrelated.dispose();
    release.resolve();
    const owner = await pending;
    try {
      expect(exposed).toBe(true);
      expect(readFileSync(test.configPath, "utf8")).toBe('theme = "charcoal"\n');
      expect(owner.snapshot().status.kind).toBe("valid");
    } finally { await owner.dispose(); }
  });

  it("does not publish a moved account setting when the ownership write fails", async () => {
    const test = fixture();
    const original = "show_thinking = true\n[subscription_usage]\nalert_thresholds = [80]\n";
    writeFileSync(test.configPath, original);
    let fail = true;
    const owner = await createRuntimeConfigOwner({
      configPath: test.configPath, env: {}, watch: false,
      withOwnership: (location, use) => withConfigOwnership(location, (ownership) => use({
        ...ownership, write: (text) => {
          if (fail) throw new Error("injected retirement failure");
          return ownership.write(text);
        },
      })),
    });
    try {
      expect(readFileSync(test.configPath, "utf8")).toBe(original);
      expect(owner.snapshot().status).toMatchObject({ kind: "malformed", fallback: "defaults" });
      expect(owner.snapshot().config.show_thinking).toBe(false);
      fail = false;
      await owner.refresh();
      expect(owner.snapshot().config.show_thinking).toBe(true);
      fail = true;
      writeFileSync(test.configPath, original.replace("true", "false"));
      await owner.refresh();
      expect(owner.snapshot().status).toMatchObject({ kind: "malformed", fallback: "last-valid" });
      expect(owner.snapshot().config.show_thinking).toBe(true);
    } finally { await owner.dispose(); }
  });

  it("publishes retired values and a moved account setting together or not at all", async () => {
    const test = fixture();
    const invalid = 'theme = "cursor"\n[subscription_usage]\nalert_thresholds = [0]\n';
    writeFileSync(test.configPath, invalid);
    const writes: string[] = [];
    const owner = await createRuntimeConfigOwner({
      configPath: test.configPath, env: {}, watch: false,
      withOwnership: (location, use) => withConfigOwnership(location, (ownership) => use({
        ...ownership, write: (text) => {
          writes.push(text);
          return ownership.write(text);
        },
      })),
    });
    try {
      expect(owner.snapshot().status.kind).toBe("malformed");
      expect(readFileSync(test.configPath, "utf8")).toBe(invalid);
      writeFileSync(test.configPath, invalid.replace("[0]", "[80]"));
      await owner.refresh();
      expect(owner.snapshot()).toMatchObject({ status: { kind: "valid" }, config: { theme: "charcoal", subscription_usage: { profiles: { default: { alert_thresholds: [80] } } } } });
      expect(writes).toEqual([readFileSync(test.configPath, "utf8")]);
    } finally { await owner.dispose(); }
  });

  it("converts an external edit inside mutation and use-time ownership windows", async () => {
    const test = fixture();
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, env: {}, watch: false });
    try {
      writeFileSync(test.configPath, 'theme = "cursor"\n');
      expect((await owner.mutate("showThinking", false, true)).ok).toBe(true);
      const converted = { show_thinking: true, theme: "charcoal" };
      expect(Bun.TOML.parse(readFileSync(test.configPath, "utf8"))).toEqual(converted);
      writeFileSync(test.configPath, 'show_thinking = true\ntheme = "cursor"\n');
      const read = await owner.revalidateUseTime((value) => value, (value) => value);
      expect(read.kind === "text" ? Bun.TOML.parse(read.text) : undefined).toEqual(converted);
      expect(Bun.TOML.parse(readFileSync(test.configPath, "utf8"))).toEqual(converted);
    } finally { await owner.dispose(); }
  });

  it("defaults idle compaction for previous files and persists live changes", async () => {
    const test = fixture();
    const previous = 'show_thinking = true\n[profiles.personal.roles.chat]\nmodel = "old-model"\n';
    writeFileSync(test.configPath, previous);
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    let changes = 0;
    const unsubscribe = owner.subscribe("idleCompaction", () => { changes++; });
    try {
      expect(owner.snapshot().config.idle_compaction).toBe(true);
      expect((await owner.mutate("idleCompaction", true, false)).ok).toBe(true);
      expect(changes).toBe(1);
      expect(owner.snapshot().config.idle_compaction).toBe(false);
      expect(owner.snapshot().config.profiles.personal?.roles.chat?.model).toBe("old-model");
      expect(readFileSync(test.configPath, "utf8")).toContain("idle_compaction = false");
      await owner.refresh();
      expect(owner.snapshot().config.idle_compaction).toBe(false);
    } finally { await unsubscribe(); await owner.dispose(); }
  });
  it("retains the last valid config and publishes status changes through repair", async () => {
    const test = fixture();
    writeFileSync(test.configPath, "show_thinking = true\n");
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      expect(owner.snapshot().config.show_thinking).toBe(true);
      expect(owner.snapshot().status).toEqual({ kind: "valid" });
      const revision = owner.snapshot().revision;
      const statuses: string[] = [];
      owner.subscribeAll((next) => { statuses.push(next.status.kind); });
      writeFileSync(test.configPath, "show_thinking = [\n");
      await owner.refresh();
      expect(owner.snapshot().revision).toBe(revision + 1);
      expect(owner.snapshot().config.show_thinking).toBe(true);
      expect(owner.snapshot().status).toEqual({ kind: "malformed", fallback: "last-valid", message: expect.stringContaining(`Failed to parse config file ${test.configPath}`) });
      writeFileSync(test.configPath, "show_thinking = true\n");
      await owner.refresh();
      expect(statuses).toEqual(["malformed", "valid"]);
      expect(owner.snapshot().config.show_thinking).toBe(true);
      expect(owner.snapshot().status.kind).toBe("valid");
      expect(owner.snapshot().diagnostics).toEqual([]);
      writeFileSync(test.configPath, "show_thinking = false\n");
      expect((await owner.refresh()).config.show_thinking).toBe(false);
    } finally {
      await owner.dispose();
    }
  });

  it("retains an invalid module selection without resetting other settings and applies its repair", async () => {
    const test = fixture();
    writeFileSync(test.configPath, 'show_thinking = true\ndisabled_modules = ["remote"]\n');
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const modules = owner.snapshot().config.modules;
      writeFileSync(test.configPath, 'show_thinking = false\ndisabled_modules = ["nope"]\n');
      await owner.refresh();
      expect(owner.snapshot().config.modules).toEqual(modules);
      expect(owner.snapshot().config.show_thinking).toBe(false);
      expect(owner.snapshot().warnings.join("\n")).toContain("nope");
      writeFileSync(test.configPath, "disabled_modules = []\n");
      await owner.refresh();
      expect(owner.snapshot().config.modules).toContain("remote");
      expect(owner.snapshot().warnings).toEqual([]);
    } finally {
      await owner.dispose();
    }
  });

  it("keeps default fallback provenance and prior normalization diagnostics across malformed refreshes", async () => {
    const test = fixture();
    writeFileSync(test.configPath, 'allow_persistent_processes = "invalid"\nshow_thinking = "invalid"\n');
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      expect(owner.snapshot().status).toEqual({ kind: "malformed", fallback: "defaults", message: expect.stringContaining('- show_thinking: found "invalid"; expected boolean') });
      expect(owner.snapshot().diagnostics).toContainEqual({ kind: "setting", settingId: "allowPersistentProcesses", path: ["allow_persistent_processes"], reason: "normalized-value" });
      expect(owner.snapshot().diagnostics).toContainEqual({ kind: "setting", settingId: "showThinking", path: ["show_thinking"], reason: "invalid-value" });
      await owner.refresh();
      expect(owner.snapshot().status).toEqual({ kind: "malformed", fallback: "defaults", message: expect.stringContaining('- show_thinking: found "invalid"; expected boolean') });
    } finally {
      await owner.dispose();
    }
  });

  it("names no key that was pasted into the wrong setting, in a warning or in a fault", async () => {
    const test = fixture();
    const key = `sk-ant-api03-${"Ab1_".repeat(8)}`;
    writeFileSync(test.configPath, `disabled_prompt_sections = ["${key}"]\n`);
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, env: {}, watch: false });
    try {
      const warned = owner.snapshot().warnings.join("\n");
      expect(warned).toContain('Unknown section in "disabled_prompt_sections": [redacted secret].');
      writeFileSync(test.configPath, `show_thinking = "${key}"\n`);
      await owner.refresh();
      expect(owner.snapshot().status).toMatchObject({ kind: "malformed", message: expect.stringContaining('- show_thinking: found "[redacted secret]"; expected boolean') });
    } finally { await owner.dispose(); }
  });

  it("distinguishes missing files from refused and oversized malformed snapshots", async () => {
    const test = fixture();
    const missing = await createRuntimeConfigOwner({ userDataRoot: test.root, watch: false });
    expect(missing.snapshot().status.kind).toBe("missing");
    await missing.dispose();

    writeFileSync(join(test.root, "outside.toml"), "show_thinking = true\n");
    symlinkSync(join(test.root, "outside.toml"), test.configPath);
    const refused = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    expect(refused.snapshot().status.kind).toBe("malformed");
    expect(refused.snapshot().status).toEqual({ kind: "malformed", fallback: "defaults", message: "Config file was refused or unreadable." });
    rmSync(test.configPath);
    writeFileSync(test.configPath, "x".repeat(1024 * 1024 + 1));
    await refused.refresh();
    expect(refused.snapshot().status.kind).toBe("malformed");
    const invalidUtf8 = Buffer.concat([Buffer.from("# "), Buffer.from([0xff]), Buffer.from("\n")]);
    writeFileSync(test.configPath, invalidUtf8);
    await refused.refresh();
    expect(refused.snapshot().status.kind).toBe("malformed");
    const mutation = await refused.mutate("showThinking", CONFIG_VALUE_ABSENT, true);
    expect(mutation.ok).toBe(false);
    if (!mutation.ok) expect(mutation.kind).toBe("parse-or-decode-failed");
    expect(readFileSync(test.configPath)).toEqual(invalidUtf8);
    await refused.dispose();
  });

  it("retains the last valid snapshot when a later descriptor read is refused", async () => {
    const test = fixture();
    writeFileSync(test.configPath, "show_thinking = true\n");
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    rmSync(test.configPath);
    mkdirSync(test.configPath);
    await owner.refresh();
    expect(owner.snapshot().status.kind).toBe("malformed");
    expect(owner.snapshot().config.show_thinking).toBe(true);
    await owner.dispose();
  });

  it("rejects a stale expected value without publishing", async () => {
    const test = fixture();
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const before = owner.snapshot();
      const result = await owner.mutate("showThinking", true, true);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("stale mutation unexpectedly committed");
      expect(result.kind).toBe("stale");
      expect(owner.snapshot()).toBe(before);
      const source = 'theme = "aura"\nshow_thinking = true\n[notifications]\ndesktop = false\n[profiles.work.providers.github_copilot]\nmonthly_credit_cap = 100\n';
      writeFileSync(test.configPath, source);
      await owner.refresh();
      const beforeReset = owner.snapshot();
      const edited = source.replace("monthly_credit_cap = 100", "monthly_credit_cap = 200");
      writeFileSync(test.configPath, edited);
      const reset = await owner.resetSettings("work");
      expect(reset.ok).toBe(false);
      if (!reset.ok) expect(reset.kind).toBe("stale");
      expect(readFileSync(test.configPath, "utf8")).toBe(edited);
      expect(owner.snapshot()).toBe(beforeReset);
    } finally {
      await owner.dispose();
    }
  });

  it("applies semantic CAS to one profile Git AI attribution overlay", async () => {
    const test = fixture();
    writeFileSync(test.configPath, '[profiles.work.roles.review]\nmodel = "gpt-5.4-mini"\n');
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const enabled = await owner.mutateProfileBoolean("gitAiAttribution", "work", false, true);
      expect(enabled.ok).toBe(true);
      expect(owner.snapshot().config.profiles.work?.git_ai_attribution).toBe(true);

      const stale = await owner.mutateProfileBoolean("gitAiAttribution", "work", false, true);
      expect(stale.ok).toBe(false);
      if (stale.ok) throw new Error("stale profile mutation unexpectedly committed");
      expect(stale.kind).toBe("stale");

      const disabled = await owner.mutateProfileBoolean("gitAiAttribution", "work", true, false);
      expect(disabled.ok).toBe(true);
      expect(readFileSync(test.configPath, "utf8")).toBe('[profiles.work.roles.review]\nmodel = "gpt-5.4-mini"\n');
      expect(owner.snapshot().config.profiles.work?.git_ai_attribution).toBe(false);
    } finally {
      await owner.dispose();
    }
  });

  it("keeps project settings per project: a config without the section reads defaults, writes persist across reopen and never touch other projects or settings", async () => {
    const test = fixture();
    writeFileSync(test.configPath, "show_thinking = true\n");
    const first = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      // The previous file shape has no `projects` section.
      expect(first.snapshot().config.projects).toEqual({});
      expect(first.snapshot().config.show_thinking).toBe(true);

      expect((await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 0, 14)).ok).toBe(true);
      const stale = await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 0, 14);
      expect(stale.ok).toBe(false);
      if (stale.ok) throw new Error("stale project mutation unexpectedly committed");
      expect(stale.kind).toBe("stale");
      expect((await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/b", 0, 7)).ok).toBe(true);
      expect((await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/b", 7, 0)).ok).toBe(true);
      expect((await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 14, 1.5)).ok).toBe(false);
      expect((await first.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 14, -1)).ok).toBe(false);
      expect(first.snapshot().config.projects["/scratch/b"]?.auto_delete_session_days).toBe(0);
    } finally {
      await first.dispose();
    }

    writeFileSync(test.configPath, readFileSync(test.configPath, "utf8").replaceAll("auto_delete_session_days =", '"auto_delete_session_days" ='));
    const reopened = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const { config } = reopened.snapshot();
      expect(config.projects["/scratch/b"]?.auto_delete_session_days).toBe(0);
      expect(config.show_thinking).toBe(true);
      expect(config.projects["/scratch/a"]?.auto_delete_session_days).toBe(14);
      expect((await reopened.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 14, 30)).ok).toBe(true);
      expect(reopened.snapshot().config.projects["/scratch/a"]?.auto_delete_session_days).toBe(30);
      expect(Bun.TOML.parse(readFileSync(test.configPath, "utf8"))).toEqual({
        show_thinking: true,
        projects: { "/scratch/a": { auto_delete_session_days: 30 }, "/scratch/b": { auto_delete_session_days: 0 } },
      });
    } finally {
      await reopened.dispose();
    }
  });

  it("applies semantic CAS to one profile provider setting overlay", async () => {
    const test = fixture();
    writeFileSync(test.configPath, '[profiles.work.roles.review]\nmodel = "gpt-5.4-mini"\n\n[profiles.personal.providers.github_copilot]\nmonthly_credit_cap = 0\n');
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    const revisions: number[] = [];
    owner.subscribeAll((snapshot) => { revisions.push(snapshot.revision); });
    const cap = (profileId: string, expected: number, value: number) => owner.mutateProfileProviderSetting(profileId, "github_copilot", "monthly_credit_cap", expected, value, 3_900);
    try {
      const capped = await cap("work", 3_900, 1_200);
      expect(capped.ok).toBe(true);
      expect(owner.snapshot().config.profiles.work?.providers.github_copilot?.monthly_credit_cap).toBe(1_200);
      expect(readFileSync(test.configPath, "utf8")).toContain('[profiles.work.providers.github_copilot]\nmonthly_credit_cap = 1200');

      const beforeStale = readFileSync(test.configPath, "utf8");
      const stale = await cap("work", 3_900, 0);
      expect(stale.ok).toBe(false);
      expect(readFileSync(test.configPath, "utf8")).toBe(beforeStale);
      expect(revisions).toEqual([1]);

      const disabled = await cap("work", 1_200, 0);
      expect(disabled.ok).toBe(true);
      expect(owner.snapshot().config.profiles.work?.providers.github_copilot?.monthly_credit_cap).toBe(0);
      const personal = await cap("personal", 0, 500);
      expect(personal.ok).toBe(true);
      expect(owner.snapshot().config.profiles.personal?.providers.github_copilot?.monthly_credit_cap).toBe(500);
      expect(revisions).toEqual([1, 2, 3]);
    } finally {
      await owner.dispose();
    }
  });

  it("matches the projected default and writes the regular table without touching an array table", async () => {
    const test = fixture();
    writeFileSync(test.configPath, '[web_search]\ntimeout=5\n[[other]]\nprovider="private"\n');
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const result = await owner.mutate("webSearchProvider", "chatgpt", "exa");
      expect(result.ok).toBe(true);
      expect(readFileSync(test.configPath, "utf8")).toBe('[web_search]\nprovider = "exa"\ntimeout=5\n[[other]]\nprovider="private"\n');
      expect(owner.snapshot().config.web_search.provider).toBe("exa");
    } finally {
      await owner.dispose();
    }
  });

  it("publishes warning-only changes and ignores unchanged refresh hints", async () => {
    const test = fixture();
    writeFileSync(test.configPath, "future_key = true\n");
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    try {
      const warned = owner.snapshot();
      expect(warned.warnings.length).toBe(1);
      expect(await owner.refresh()).toBe(warned);
      writeFileSync(test.configPath, "another_future_key = true\n");
      const next = await owner.refresh();
      expect(next.revision).toBe(warned.revision + 1);
      expect(next.config).toEqual(warned.config);
      expect(next.warnings).not.toEqual(warned.warnings);
    } finally {
      await owner.dispose();
    }
  });

  it("owns one resident watcher and closes it on disposal", async () => {
    const test = fixture();
    let watches = 0;
    let closes = 0;
    const owner = await createRuntimeConfigOwner({
      configPath: test.configPath,
      watchFile: () => {
        watches += 1;
        return { dispose: () => { closes += 1; } };
      },
    });
    expect(watches).toBe(1);
    await owner.dispose();
    expect(closes).toBe(1);
    await owner.dispose();
    expect(closes).toBe(1);
  });

  it("subscribes to retained sections", async () => {
    const test = fixture();
    const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
    let publications = 0;
    owner.subscribe("profiles", () => { publications += 1; });
    try {
      writeFileSync(test.configPath, "[profiles.personal.roles.chat]\nmodel = \"claude-opus-5-5\"\n");
      await owner.refresh();
      expect(publications).toBe(1);
    } finally {
      await owner.dispose();
    }
  });

  it("keeps runtime config diagnostics closed in the real JSONL sink", async () => {
    const test = fixture();
    const sentinels = ["SECRET_TOML_FRAGMENT", "SECRET_SUBSCRIBER_TEXT", "SECRET_PROVIDER_ID", "https://secret.example", "secret-model"];
    await Log.init({ stateDir: projectStateDir(test.root), level: "DEBUG" });
    try {
      writeFileSync(test.configPath, `unknown_SECRET_TOML_FRAGMENT = [\n`);
      const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false });
      owner.subscribeAll(() => { throw new Error(sentinels[1]); });
      writeFileSync(test.configPath, "show_thinking = true\n");
      await owner.refresh();
      publishCustomProvidersFromConfig({
        custom_providers: {
          SECRET_PROVIDER_ID: { base_url: "https://secret.example", models: ["secret-model"] },
          alpha: { base_url: "https://secret.example", models: ["secret-model"] },
          beta: { base_url: "https://secret.example", models: ["secret-model"] },
        },
        local_providers: {},
      });
      await owner.dispose();
    } finally {
      // The level is process-global; a later file in this process expects INFO.
      await Log.init({ stateDir: projectStateDir(test.root), level: "INFO" });
      await Log.closeGlobal();
    }
    const logDir = join(test.root, ".flywheel", "log");
    const contents = readdirSync(logDir).map((name) => readFileSync(join(logDir, name), "utf8")).join("\n");
    for (const sentinel of sentinels) expect(contents).not.toContain(sentinel);
    expect(contents).toContain("runtime-config-read-malformed");
    expect(contents).toContain("runtime-config-subscriber-failed");
    expect(contents).toContain("custom-provider-config-rejected");
    expect(contents).toContain("custom-provider-config-warning");
  });

  it("publishes a saved publication verification or durability warning once", async () => {
    const test = fixture();
    const owner = await createRuntimeConfigOwner({
      configPath: test.configPath,
      watch: false,
      withOwnership: async (_location, use) => use({
        read: () => ({ kind: "missing" }),
        readText: () => "",
        write: () => new Error("directory sync unavailable"),
      }),
    });
    let publications = 0;
    owner.subscribeAll(() => { publications += 1; });
    try {
      const result = await owner.mutate("showThinking", CONFIG_VALUE_ABSENT, true);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.durabilityWarning).toBe("directory sync unavailable");
        expect(result.snapshot.warnings.at(-1)).toBe("Config saved but publication verification or durability could not be confirmed.");
      }
      expect(publications).toBe(1);
    } finally {
      await owner.dispose();
    }
  });

  it("preserves mutation failure stages", async () => {
    const cases = [
      {
        kind: "lock-failed",
        withOwnership: (async () => { throw new Error("ownership unavailable"); }) satisfies NonNullable<RuntimeConfigOwnerOptions["withOwnership"]>,
      },
      {
        kind: "parse-or-decode-failed",
        withOwnership: (async (_location, use) => use({ read: () => ({ kind: "text", text: "show_thinking = [\n" }), readText: () => "show_thinking = [\n", write: () => undefined })) satisfies NonNullable<RuntimeConfigOwnerOptions["withOwnership"]>,
      },
      {
        kind: "write-not-applied",
        withOwnership: (async (_location, use) => use({ read: () => ({ kind: "missing" }), readText: () => "", write: () => { throw new Error("rename unavailable"); } })) satisfies NonNullable<RuntimeConfigOwnerOptions["withOwnership"]>,
      },
      {
        kind: "write-outcome-unknown",
        withOwnership: (async (_location, use) => use({ read: () => ({ kind: "missing" }), readText: () => "", write: () => { throw new ConfigPublicationError("unknown"); } })) satisfies NonNullable<RuntimeConfigOwnerOptions["withOwnership"]>,
      },
    ] as const;

    for (const testCase of cases) {
      const test = fixture();
      const owner = await createRuntimeConfigOwner({ configPath: test.configPath, watch: false, withOwnership: testCase.withOwnership });
      const before = owner.snapshot();
      let publications = 0;
      let applications = 0;
      owner.subscribeAll(() => { publications += 1; });
      owner.subscribe("showThinking", () => { applications += 1; });
      try {
        const result = await owner.mutate("showThinking", CONFIG_VALUE_ABSENT, true);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.kind).toBe(testCase.kind);
        expect(owner.snapshot()).toBe(before);
        expect(publications).toBe(0);
        expect(applications).toBe(0);
        if (testCase.kind === "write-not-applied") expect(existsSync(test.configPath)).toBe(false);
      } finally {
        await owner.dispose();
      }
    }
  });
});
