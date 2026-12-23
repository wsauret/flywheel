import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { decodeModuleState } from "../../../../src/orchestration/config/module-descriptor.js";
import { DEFAULT_MODULE_IDS, DEFAULT_OFF_MODULE_IDS, MODULE_IDS } from "../../../../src/protocol/runtime/module-ids.js";
import {
  applyModulePreset,
  updateModuleMember,
  updateCapabilityModules,
  updateWorkflowsMode,
} from "../../../../src/orchestration/config/policy/module-selection-writer.js";

/** The `disabled_modules` value whose enabled set is exactly `enabled`. */
function disabledList(enabled: readonly string[]): string {
  return `[${DEFAULT_MODULE_IDS.filter((id) => !enabled.includes(id)).map((id) => `"${id}"`).join(", ")}]`;
}

async function withConfig(source: string, run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flywheel-settings-"));
  const path = join(dir, "flywheel.toml");
  try {
    await writeFile(path, source);
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** The two persisted lists: the default-on modules that `enabled` leaves off and the default-off modules it turns on. */
function expectPersistedSelection(text: string, enabled: readonly string[]): void {
  const selected = new Set(enabled);
  for (const [field, members] of [["disabled_modules", DEFAULT_MODULE_IDS.filter((id) => !selected.has(id))], ["enabled_modules", DEFAULT_OFF_MODULE_IDS.filter((id) => selected.has(id))]] as const) {
    if (members.length === 0) expect(text).not.toMatch(new RegExp(`^${field}\\s*=`, "m"));
    else expect(text).toContain(`${field} = [${members.map((id) => `"${id}"`).join(", ")}]`);
  }
  expect(decodeModuleState(text).moduleIds).toEqual(MODULE_IDS.filter((id) => enabled.includes(id)));
}

describe("complete and member capability module writes", () => {
  test("refuses an enabled_modules list that names anything but a default-off module, and Full repairs it", async () => {
    for (const source of [
      'enabled_modules = ["provider-anthropic-api"]\n',
      'enabled_modules = "provider-google-antigravity"\n',
      'enabled_modules = ["provider-google-antigravity", "unknown"]\n',
    ]) {
      await withConfig(source, async (path) => {
        const state = decodeModuleState(source);
        expect(state.error).toBeDefined();
        expect(await applyModulePreset("full", { descriptorIdentity: state.identity }, { configPath: path })).toEqual({ ok: true });
        const repaired = await readFile(path, "utf8");
        expect(Object.hasOwn(Bun.TOML.parse(repaired), "enabled_modules")).toBe(false);
        expect(decodeModuleState(repaired).error).toBeUndefined();
        expect(decodeModuleState(repaired).moduleIds).toEqual(DEFAULT_MODULE_IDS);
      });
    }
  });

  test("writes complete selections as a canonical disabled complement and is byte-idempotent", async () => {
    await withConfig('show_thinking = true\n\n[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n', async (path) => {
      expect(await updateCapabilityModules(["skills", "learning", "file-tools"], { configPath: path })).toEqual({ ok: true });
      const text = await readFile(path, "utf8");
      expectPersistedSelection(text, ["file-tools", "learning", "skills"]);
      expect(text).toContain("show_thinking = true");
      expect(text.indexOf("disabled_modules")).toBeLessThan(text.indexOf("[profiles.personal.roles.chat]"));
      expect(await updateCapabilityModules(["file-tools", "skills", "learning"], { configPath: path })).toEqual({ ok: true });
      expect(await readFile(path, "utf8")).toBe(text);
    });
  });

  test("writes the empty selection, and a selection whose dependency is off", async () => {
    await withConfig(`disabled_modules = ${disabledList(["skills"])}\n`, async (path) => {
      expect(await updateCapabilityModules([], { configPath: path })).toEqual({ ok: true });
      expectPersistedSelection(await readFile(path, "utf8"), []);
      expect(await updateCapabilityModules(["workflows"], { configPath: path })).toEqual({ ok: true });
      const state = decodeModuleState(await readFile(path, "utf8"));
      expect(state.moduleIds).toEqual(["workflows"]);
      expect(state.capabilities).toEqual([]);
    });
  });

  test("adds and removes one member while unrelated bytes survive", async () => {
    const source = `# account settings\nshow_thinking = true\ndisabled_modules = ${disabledList(["skills"])}\n\n[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"\n`;
    await withConfig(source, async (path) => {
      expect(await updateModuleMember("learning", false, true, { configPath: path })).toEqual({ ok: true });
      const added = await readFile(path, "utf8");
      expectPersistedSelection(added, ["learning", "skills"]);
      expect(added).toContain("# account settings");
      expect(added).toContain('[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"');
      expect(await updateModuleMember("learning", true, false, { configPath: path })).toEqual({ ok: true });
      expectPersistedSelection(await readFile(path, "utf8"), ["skills"]);
    });
  });

  test("a default-off module is off with no selection, its turn-on is the only enabled_modules member, and Full and a turn-off remove it (PI-CAP-002)", async () => {
    const antigravity = "provider-google-antigravity";
    expect(decodeModuleState("").moduleIds).toEqual(DEFAULT_MODULE_IDS);
    expect(DEFAULT_MODULE_IDS).not.toContain(antigravity);
    await withConfig("show_thinking = true\n", async (path) => {
      expect(await updateModuleMember(antigravity, false, true, { configPath: path })).toEqual({ ok: true });
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ show_thinking: true, enabled_modules: [antigravity] });
      expect(await updateModuleMember("learning", true, false, { configPath: path })).toEqual({ ok: true });
      const both = await readFile(path, "utf8");
      expect(Bun.TOML.parse(both)).toEqual({ show_thinking: true, enabled_modules: [antigravity], disabled_modules: ["learning"] });
      expectPersistedSelection(both, [...DEFAULT_MODULE_IDS.filter((id) => id !== "learning"), antigravity]);
      expect(await applyModulePreset("full", { descriptorIdentity: decodeModuleState(both).identity }, { configPath: path })).toEqual({ ok: true });
      const full = await readFile(path, "utf8");
      expect(Bun.TOML.parse(full)).toMatchObject({ show_thinking: true });
      expect(decodeModuleState(full).moduleIds).toEqual(DEFAULT_MODULE_IDS);
      expect(await updateModuleMember(antigravity, false, true, { configPath: path })).toEqual({ ok: true });
      expect(await updateModuleMember(antigravity, true, false, { configPath: path })).toEqual({ ok: true });
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).not.toHaveProperty("enabled_modules");
    });
    // A default-off module that a list written before it was off by default names is off either way.
    expect(decodeModuleState(`disabled_modules = ["${antigravity}"]\n`).moduleIds).toEqual(DEFAULT_MODULE_IDS);
    expect(decodeModuleState('enabled_modules = ["learning"]\n').error).toContain("enabled_modules");
  });

  test("the selection lists land in the root table under a commented table header, and a quoted list key is edited in place", async () => {
    await withConfig("show_thinking = true\n\n[profiles.work] # work account\nallow_training_routes = true\n", async (path) => {
      expect(await updateModuleMember("provider-google-antigravity", false, true, { configPath: path })).toEqual({ ok: true });
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ show_thinking: true, enabled_modules: ["provider-google-antigravity"], profiles: { work: { allow_training_routes: true } } });
    });
    await withConfig('"disabled_modules" = ["learning"]\n', async (path) => {
      expect(await updateModuleMember("bash", true, false, { configPath: path })).toEqual({ ok: true });
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ disabled_modules: ["bash", "learning"] });
    });
  });

  test("concurrent member updates re-read inside ownership and lose no update", async () => {
    await withConfig("", async (path) => {
      await Promise.all([
        updateModuleMember("learning", true, false, { configPath: path }),
        updateModuleMember("subagents", true, false, { configPath: path }),
      ]);
      const text = await readFile(path, "utf8");
      expectPersistedSelection(text, DEFAULT_MODULE_IDS.filter((id) => id !== "learning" && id !== "subagents"));
    });
  });

  test("member writes refuse invalid state without mutation", async () => {
    const source = 'disabled_modules = ["skills", "unknown"]\n';
    await withConfig(source, async (path) => {
      expect((await updateModuleMember("learning", false, true, { configPath: path })).ok).toBe(false);
      expect(await readFile(path, "utf8")).toBe(source);
    });
  });
});

describe("capability presets and workflow mode", () => {
  test("Full writes the catalog and ON while Minimal preserves confirmation", async () => {
    const source = `disabled_modules = ${disabledList(["skills"])}\nrequire_workflow_confirmation = true\n`;
    await withConfig(source, async (path) => {
      expect(await applyModulePreset("full", { descriptorIdentity: decodeModuleState(source).identity }, { configPath: path })).toEqual({ ok: true });
      const full = await readFile(path, "utf8");
      expectPersistedSelection(full, DEFAULT_MODULE_IDS);
      expect(full).toContain("require_workflow_confirmation = false");
      expect(await applyModulePreset("minimal", { descriptorIdentity: decodeModuleState(full).identity }, { configPath: path })).toEqual({ ok: true });
      const minimal = await readFile(path, "utf8");
      expectPersistedSelection(minimal, []);
      expect(minimal).toContain("require_workflow_confirmation = false");
    });
  });

  test("repairs the invalid descriptor currently held by the caller", async () => {
    const source = 'disabled_modules = ["unknown-a"]\nshow_thinking = true\n';
    await withConfig(source, async (path) => {
      const expected = decodeModuleState(source);
      expect(expected.error).toContain("unknown-a");
      expect(await applyModulePreset("minimal", { descriptorIdentity: expected.identity }, { configPath: path })).toEqual({ ok: true });
      const repaired = await readFile(path, "utf8");
      expectPersistedSelection(repaired, []);
      expect(repaired).toContain("show_thinking = true");
    });
  });

  test("rejects a stale invalid descriptor after a different invalid edit", async () => {
    const first = 'disabled_modules = ["unknown-a"]\n';
    const second = 'disabled_modules = ["unknown-b"]\n';
    await withConfig(first, async (path) => {
      const expected = decodeModuleState(first);
      await writeFile(path, second);
      const result = await applyModulePreset("minimal", { descriptorIdentity: expected.identity }, { configPath: path });
      expect(result.ok).toBe(false);
      expect(await readFile(path, "utf8")).toBe(second);
    });
  });

  test("does not stale a preset after an unrelated config edit", async () => {
    const first = 'disabled_modules = ["skills"]\nshow_thinking = true\n';
    const second = 'disabled_modules = ["skills"]\nshow_thinking = false\n';
    await withConfig(first, async (path) => {
      const expected = decodeModuleState(first);
      await writeFile(path, second);
      expect(await applyModulePreset("minimal", { descriptorIdentity: expected.identity }, { configPath: path })).toEqual({ ok: true });
      const updated = await readFile(path, "utf8");
      expectPersistedSelection(updated, []);
      expect(updated).toContain("show_thinking = false");
    });
  });

  test("workflow mode changes capability and preference in one commit", async () => {
    await withConfig(`disabled_modules = ${disabledList(["ask-user", "skills"])}\nrequire_workflow_confirmation = true\n`, async (path) => {
      expect(await updateWorkflowsMode("off", "on", { configPath: path })).toEqual({ ok: true });
      expectPersistedSelection(await readFile(path, "utf8"), ["ask-user", "skills", "workflows"]);
      expect(await readFile(path, "utf8")).toContain("require_workflow_confirmation = false");
      expect(await updateWorkflowsMode("on", "off", { configPath: path })).toEqual({ ok: true });
      const off = await readFile(path, "utf8");
      expectPersistedSelection(off, ["ask-user", "skills"]);
      expect(off).toContain("require_workflow_confirmation = false");
      expect(await updateWorkflowsMode("off", "ask", { configPath: path })).toEqual({ ok: true });
      expect(await readFile(path, "utf8")).toContain("require_workflow_confirmation = true");
    });
  });

  test("workflow mode refuses enablement without Skills", async () => {
    const source = `disabled_modules = ${disabledList(["subagents"])}\nrequire_workflow_confirmation = true\n`;
    await withConfig(source, async (path) => {
      const result = await updateWorkflowsMode("off", "ask", { configPath: path });
      expect(result.ok).toBe(false);
      expect(await readFile(path, "utf8")).toBe(source);
    });
  });
});

const MULTILINE_MODULES = [
  "# account settings",
  "show_thinking = true",
  "disabled_modules = [ # chosen by hand",
  ...DEFAULT_MODULE_IDS.filter((id) => !["ask-user", "workflows", "skills"].includes(id)).map((id) => `  "${id}",`),
  "] # selection ends here",
  "require_workflow_confirmation = true",
  "",
  "[profiles.personal.roles.chat]",
  'model = "gpt-5.4-mini"',
  "",
].join("\n");

describe("multiline TOML and line endings", () => {
  test("complete, member, and workflow writers replace the entire multiline value", async () => {
    const writers = [
      { run: async (path: string) => await updateCapabilityModules(["skills", "learning"], { configPath: path }), enabled: ["skills", "learning"] },
      { run: async (path: string) => await updateModuleMember("learning", false, true, { configPath: path }), enabled: ["ask-user", "learning", "skills", "workflows"] },
      { run: async (path: string) => await updateWorkflowsMode("ask", "on", { configPath: path }), enabled: ["ask-user", "skills", "workflows"] },
    ];
    for (const writer of writers) {
      await withConfig(MULTILINE_MODULES, async (path) => {
        expect((await writer.run(path)).ok).toBe(true);
        const text = await readFile(path, "utf8");
        expect(occurrences(text, "disabled_modules = ")).toBe(1);
        expectPersistedSelection(text, writer.enabled);
        expect(text).toContain("# account settings");
        expect(text).toContain('[profiles.personal.roles.chat]\nmodel = "gpt-5.4-mini"');
        expect(text).not.toContain("# chosen by hand");
      });
    }
  });

  test("preserves CRLF bytes outside the replaced value", async () => {
    const source = 'show_thinking = true\r\ndisabled_modules = [\r\n  "learning",\r\n  "mcp",\r\n]\r\n';
    await withConfig(source, async (path) => {
      expect(await updateCapabilityModules(["skills"], { configPath: path })).toEqual({ ok: true });
      const text = await readFile(path, "utf8");
      expect(text).toContain("show_thinking = true\r\n");
      expect(text).toContain(`disabled_modules = ${disabledList(["skills"])}\r\n`);
    });
  });
});
