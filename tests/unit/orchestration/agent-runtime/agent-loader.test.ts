import { describe, expect, it, spyOn } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Log } from "../../../../src/infra/diagnostics/log.js";
import { loadStandalonePersonaRegistry } from "../../../../src/workflows/agents/registry.js";
import { personaIdentitySha256 } from "../../../../src/workflows/control-facts/definition-identity.js";
import { repoDefinitions } from "../../../helpers/project-definitions.js";

const SKILL_REVISION = repoDefinitions().skills();
const PERSONA_DIR = fileURLToPath(new URL("../../../../src/workflows/agents/personas", import.meta.url));

describe("loadStandalonePersonaRegistry", () => {
  it("loads nested installed personas and skips dangling links", () => {
    const dir = mkdtempSync(join(tmpdir(), "flywheel-agent-loader-"));
    try {
      mkdirSync(join(dir, "reviewers"));
      writeFileSync(join(dir, "reviewers", "valid.md"), [
        "---",
        "name: valid-agent",
        "description: Valid agent",
        "role: reviewer",
        "tools:",
        "  - read",
        "---",
        "Use evidence.",
      ].join("\n"));
      symlinkSync(join(dir, "missing-target.md"), join(dir, "dangling.md"));

      const registry = loadStandalonePersonaRegistry(dir, SKILL_REVISION);

      expect(registry.get("valid-agent")).toMatchObject({ kind: "persona", role: "reviewer", systemPrompt: "Use evidence." });
      expect(registry.has("dangling")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns about malformed frontmatter but loads a valid CRLF persona", () => {
    const dir = mkdtempSync(join(tmpdir(), "flywheel-agent-loader-"));
    const warn = spyOn(Log.create({ service: "agent-registry" }), "warn");
    try {
      writeFileSync(join(dir, "broken.md"), "no frontmatter here");
      writeFileSync(join(dir, "valid.md"), [
        "---",
        "name: valid-agent",
        "description: Valid agent",
        "role: reviewer",
        "tools:",
        "  - read",
        "---",
        "Use evidence.",
      ].join("\r\n"));

      const registry = loadStandalonePersonaRegistry(dir, SKILL_REVISION);

      expect(registry.get("valid-agent")).toMatchObject({ kind: "persona", systemPrompt: "Use evidence." });
      const warned = warn.mock.calls.some(([msg, extra]) =>
        msg === "skipping unreadable persona file"
        && typeof extra?.filePath === "string"
        && extra.filePath.endsWith("broken.md"));
      expect(warned).toBe(true);
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a persona file with a key that the grammar does not know, and the warning names the file and the key", () => {
    const dir = mkdtempSync(join(tmpdir(), "flywheel-agent-loader-"));
    using warn = spyOn(Log.create({ service: "agent-registry" }), "warn");
    try {
      writeFileSync(join(dir, "scout.md"), ["---", "name: scout", "description: Path finder", "role: explorer", "projectContext: false", "tools:", "  - read", "---", "Find paths."].join("\n"));

      expect(loadStandalonePersonaRegistry(dir, SKILL_REVISION).has("scout")).toBe(false);
      expect(warn).toHaveBeenCalledWith("skipping unreadable persona file", { filePath: join(dir, "scout.md"), reason: expect.stringContaining('["projectContext"]') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // An override renders its capability markers raw, so a byte-identical copy
  // is a different procedure: a resumed workflow must report it as drift.
  it("gives a byte-identical project override of a marker-bearing bundled persona its own identity, and the override hashes as an external persona", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "flywheel-agent-loader-"));
    try {
      copyFileSync(join(PERSONA_DIR, "ship.md"), join(projectDir, "ship.md"));
      const bundled = loadStandalonePersonaRegistry(PERSONA_DIR, SKILL_REVISION).get("ship");
      const override = loadStandalonePersonaRegistry(PERSONA_DIR, SKILL_REVISION, undefined, undefined, projectDir).get("ship");
      if (bundled?.kind !== "persona" || override?.kind !== "persona") throw new Error("Missing persona: ship");

      expect(override.systemPrompt).toBe(bundled.systemPrompt);
      expect(override.systemPrompt).toContain("{{if:bash}}");
      expect(personaIdentitySha256(override)).not.toBe(personaIdentitySha256(bundled));
      const { bundled: _mark, ...external } = bundled;
      expect(personaIdentitySha256(override)).toBe(personaIdentitySha256(external));
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
