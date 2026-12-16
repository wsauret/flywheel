import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectSkillPackageFiles,
  collectWorkflowAssets,
  GENERATED_MANIFESTS,
  manifestRestoreSource,
  validateSkillReferenceManifest,
  writeAgentAssetsManifest,
  writeWorkflowManifest,
} from "../../../scripts/build-manifest.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const temporaryDirectory = temporaryDirectories();

describe("binary manifest generation", () => {
  it("exports shipped skills separately from workflow assets and excludes development packages and the system prompt", async () => {
    const dest = join(temporaryDirectory("flywheel-manifest-"), "workflow.ts");
    await writeWorkflowManifest(dest);
    const manifest: typeof import("../../../src/workflows/provenance/asset-manifest.js") = await import(pathToFileURL(dest).href);
    const { workflowAssets: assets, skillDefinitions, moduleSkillDefinitions } = manifest;
    expect(manifest).not.toHaveProperty("systemPromptText");
    expect(skillDefinitions["code-review/SKILL.md"]).toBeDefined();
    expect(skillDefinitions["implementation/SKILL.md"]).toBeDefined();
    const experiments = moduleSkillDefinitions["experiments"];
    expect(experiments?.["experiment-charter/SKILL.md"]).toBeDefined();
    expect(experiments?.["experiment-finalize/SKILL.md"]).toBeDefined();
    expect(experiments?.["experiment-finalize/finalize.sh"]).toBeDefined();
    expect(moduleSkillDefinitions).not.toHaveProperty("development");
    for (const skills of [skillDefinitions, ...Object.values(moduleSkillDefinitions)]) {
      expect(skills["flywheel-uat/SKILL.md"]).toBeUndefined();
      expect(skills["typescript-bun/SKILL.md"]).toBeUndefined();
    }

    expect(assets).toEqual(await collectWorkflowAssets());
    expect(assets["agents/personas/reviewer-code-quality.md"]).toContain("reviewer-code-quality");
    expect(assets["references/reviewer-protocol.md"]).toContain("Reviewer Protocol");
    expect(assets["workflows/contracts/implementation-plan.json"]).toBeDefined();
    expect(assets["docs/configuration.md"]).toBe(readFileSync(join(REPO_ROOT, "src", "workflows", "docs", "configuration.md"), "utf8"));
    for (const key of Object.keys(assets)) {
      expect(key).not.toStartWith("/");
      expect(key).not.toContain("\\");
      expect(key).not.toStartWith("skills/");
      expect(key).not.toMatch(/^workflows\/[^/]+\.ya?ml$/);
      expect(key).not.toBe("bench-plan.yaml");
    }
  });

  it("keeps agent references out of the package manifest", async () => {
    const tmp = temporaryDirectory("flywheel-manifest-sources-");
    const packageDir = join(tmp, "agent-skills");
    mkdirSync(join(packageDir, "review"), { recursive: true });
    mkdirSync(join(packageDir, "references"), { recursive: true });
    writeFileSync(join(packageDir, "review", "SKILL.md"), "---\ndescription: Review\n---\nReview.");
    writeFileSync(join(packageDir, "references", "shared.md"), "Shared reference.");

    const packages = await collectSkillPackageFiles(packageDir);

    expect(packages).toEqual({ "review/SKILL.md": "---\ndescription: Review\n---\nReview." });
  });

  it("exports the system prompt and engineering doctrine from the agent asset manifest", async () => {
    const dest = join(temporaryDirectory("flywheel-manifest-"), "agent.ts");
    await writeAgentAssetsManifest(dest);
    const manifest: typeof import("../../../src/infra/definitions/agent-assets/manifest.js") = await import(pathToFileURL(dest).href);
    const source = join(REPO_ROOT, "src", "infra", "definitions", "agent-assets");
    expect(manifest.systemPromptText).toBe(readFileSync(join(source, "system-prompt.md"), "utf8"));
    expect(manifest.engineeringDoctrineText).toBe(readFileSync(join(source, "engineering-doctrine.md"), "utf8"));
    expect(manifest).not.toHaveProperty("conventionsText");
  });

  // The restore sources are what build-binary.ts writes back after bundling, so
  // drift between them and the checked-in files would leave generated content
  // committed to the tree.
  it("keeps every manifest's restore source identical to its checked-in file", () => {
    for (const manifest of GENERATED_MANIFESTS) {
      expect(readFileSync(manifest.path, "utf-8")).toBe(manifest.emptySource);
    }
  });

  it("restores a populated manifest to its checked-in empty default", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "flywheel-manifest-restore-"));
    try {
      for (const [index, manifest] of GENERATED_MANIFESTS.entries()) {
        const generatedPath = join(tmp, `generated-${index}.ts`);
        await manifest.write(generatedPath);
        const generated = readFileSync(generatedPath, "utf-8");

        expect(generated).not.toBe(manifest.emptySource);
        expect(manifestRestoreSource(manifest, generated)).toBe(manifest.emptySource);
        expect(manifestRestoreSource(manifest, manifest.emptySource)).toBe(manifest.emptySource);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects skill definitions that reference unbundled skill references", () => {
    expect(() =>
      validateSkillReferenceManifest(
        { "broken/SKILL.md": "Before {{ref:missing-protocol}} after." },
        { "references/other-protocol.md": "Other protocol." },
      ),
    ).toThrow("missing-protocol.md");
  });
});
