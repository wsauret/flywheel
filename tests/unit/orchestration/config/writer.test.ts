import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projectSettingsFile } from "../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { ConfigStaleWriteError, removeAuthProjectProfile, setAuthProjectProfile, updateDefinedSetting, updateModelAssignments } from "../../../../src/orchestration/config/writer.js";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { roleSlot } from "../../../../src/orchestration/config/models/role-selection.js";
import { AuthProfileManager } from "../../../../src/orchestration/auth/auth-profile-manager.js";

async function withConfig(source: string, run: (configPath: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-writer-strict-"));
  try {
    const configPath = join(dir, "flywheel.toml");
    await writeFile(configPath, source);
    await run(configPath, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("updateDefinedSetting", () => {
  test("preserves unrecognized root and nested keys in their original tables", async () => {
    const source = "unknown_root = true\n[notifications]\ndesktop = true\nunknown_nested = true\n";
    await withConfig(source, async (configPath, dir) => {
      expect(updateDefinedSetting("showThinking", false, { configPath, userDataRoot: dir })).toEqual({ ok: true });
      const written = await readFile(configPath, "utf8");
      expect(Bun.TOML.parse(written)).toEqual({ unknown_root: true, notifications: { desktop: true, unknown_nested: true }, show_thinking: false });
      expect(written).toContain("unknown_root = true");
      expect(written).toContain("[notifications]\ndesktop = true\nunknown_nested = true");
    });
  });
  // Each of these settings had its own writer before the generic one replaced it.
  test.each([
    ["theme", "aura", 'theme = "aura"\n'],
    ["showThinking", true, "show_thinking = true\n"],
    ["allowPersistentProcesses", true, "allow_persistent_processes = true\n"],
    ["autoInstall", false, "[updates]\nauto_install = false\n"],
    ["diffColors", "standard", 'diff_colors = "standard"\n'],
    ["proactiveCompactionThreshold", 300_000, "proactive_compaction_threshold = 300000\n"],
  ] as const)("writes each formerly dedicated setting with the same TOML result: %s", async (id, value, expected) => {
    await withConfig("", async (configPath) => {
      expect(updateDefinedSetting(id, value, { configPath })).toEqual({ ok: true });
      expect(await readFile(configPath, "utf8")).toBe(expected);
    });
  });
});

// Every model assignment and project binding write states the value it expects
// to replace, so a write from a stale view of the file changes nothing
// (ARCH-RUNTIME-060).
describe("compare-and-swap model assignment and project binding writes", () => {
  const saved = '[profiles.work.roles.chat]\nmodel = "gpt-5.5"\neffort = "low"\n';
  const saveChat = (configPath: string, dir: string, expected: { readonly kind: "value"; readonly value: { readonly model: string; readonly effort: "low" | "medium" } }) =>
    updateModelAssignments({ mutations: [{ slot: roleSlot("chat"), patch: { model: "gpt-5-mini", effort: "high" }, expected }] }, { configPath, userDataRoot: dir, authProfileId: () => "work" });

  test("a stale effort leaves the file untouched and a corrected save publishes one revision", async () => {
    await withConfig(saved, async (configPath, dir) => {
      const owner = await createRuntimeConfigOwner({ configPath, userDataRoot: dir, watch: false });
      try {
        const before = owner.snapshot().revision;
        expect(() => saveChat(configPath, dir, { kind: "value", value: { model: "gpt-5.5", effort: "medium" } })).toThrow(ConfigStaleWriteError);
        expect(await readFile(configPath, "utf8")).toBe(saved);
        saveChat(configPath, dir, { kind: "value", value: { model: "gpt-5.5", effort: "low" } });
        expect(Bun.TOML.parse(await readFile(configPath, "utf8"))).toEqual({ profiles: { work: { roles: { chat: { model: "gpt-5-mini", effort: "high" } } } } });
        expect((await owner.refresh()).revision).toBe(before + 1);
      } finally {
        await owner.dispose();
      }
    });
  });

  test("A project-profile binding whose file changed since the manager read it is refused", async () => {
    await withConfig("", async (configPath, dir) => {
      const projectRoot = join(dir, "project");
      const manager = new AuthProfileManager({ userDataRoot: dir, projectRoot, configPath, env: {}, config: () => ({ auth: { project_profiles: {} } }) });
      await manager.create("Work");
      const changed = `[auth.project_profiles]\n${JSON.stringify(projectRoot)} = "other"\n`;
      await writeFile(configPath, changed);
      for (const write of [() => manager.bind("work"), () => manager.unbind()]) {
        const result = await write();
        expect(result.ok ? undefined : result.error).toBeInstanceOf(ConfigStaleWriteError);
      }
      expect(await readFile(configPath, "utf8")).toBe(changed);
    });
  });
});

test("a project's own file takes a new auth profile beside an override of a global MCP server", async () => {
  await withConfig('[mcp.servers.shared]\ncommand = "bun"\n', async (configPath, dir) => {
    const settingsDir = projectEntryDir(dir, "app-1");
    await mkdir(settingsDir, { recursive: true, mode: 0o700 });
    const override = "[mcp.servers.shared]\nenabled = false\n";
    await writeFile(projectSettingsFile(settingsDir), `auth_profile = "work"\n${override}`);
    const options = { configPath, userDataRoot: dir, settingsDir };
    expect(setAuthProjectProfile("/work/app", "home", "work", options)).toEqual({ ok: true });
    expect(await readFile(projectSettingsFile(settingsDir), "utf8")).toBe(`auth_profile = "home"\n${override}`);
    expect(removeAuthProjectProfile("/work/app", "home", options)).toEqual({ ok: true });
    expect(await readFile(projectSettingsFile(settingsDir), "utf8")).toBe(override);
  });
});

describe("project setting writes", () => {
  test.each([
    ["commented headers for both projects", '[projects."/scratch/a"] # mine\nauto_delete_session_days = 30\n\n[projects."/scratch/b"] # kept\nauto_delete_session_days = 90\n'],
    ["an inline projects table", 'projects = { "/scratch/a" = { auto_delete_session_days = 30 }, "/scratch/b" = { auto_delete_session_days = 90 } }\n'],
    ["dotted project keys", '[projects]\n"/scratch/a".auto_delete_session_days = 30\n"/scratch/b".auto_delete_session_days = 90\n'],
  ])("writes into that project only, with %s", async (_authoredAs, text) => {
    await withConfig(text, async (configPath) => {
      const owner = await createRuntimeConfigOwner({ configPath, env: {}, watch: false });
      try {
        expect((await owner.mutateProjectSetting("autoDeleteSessionDays", "/scratch/a", 30, 1)).ok).toBe(true);
        expect(await readFile(configPath, "utf8")).toBe(text.replace("= 30", "= 1"));
        const { header } = owner.snapshot().config.projects["/scratch/a"]!;
        expect((await owner.mutateProjectSetting("header", "/scratch/a", header, ["time", "ci"])).ok).toBe(true);
      } finally {
        await owner.dispose();
      }
      expect(Bun.TOML.parse(await readFile(configPath, "utf8"))).toEqual({
        projects: { "/scratch/a": { auto_delete_session_days: 1, header: ["time", "ci"] }, "/scratch/b": { auto_delete_session_days: 90 } },
      });
    });
  });
});
