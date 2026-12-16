import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { collectModuleSkillPackageFiles } from "../../../../scripts/build-manifest.js";
import { shippedDefinitionBundles } from "../../../../src/orchestration/module-contract/module-catalog.js";
import { loadWorkflowFiles } from "../../../helpers/workflow-files.js";
import type { AssetLocation } from "../../../../src/workflows/definitions/definition-assets.js";
import { loadSkillDefinitions } from "../../../../src/workflows/skills/skills.js";
import { fileTemporaryDirectory } from "../../../helpers/directories.js";

describe("manifest-backed definition loading", () => {
  it("rejects a bundled workflow entry that carries a stray installer field", () => {
    const content = `base_default_hash: ${"a".repeat(64)}\nid: default\nname: Default\nphases:\n  - phase: work\n    brief: Do the work.`;
    const location = { root: { kind: "core" }, path: "default.yaml" } satisfies AssetLocation;
    const { results, errors } = loadWorkflowFiles([{ file: "bundled:default.yaml", location, content }], "bundled");

    expect(results.size).toBe(0);
    expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining("base_default_hash") })]);
  });
});

const TMP = fileTemporaryDirectory("flywheel-manifest-loader-test-");
const BUNDLED_SKILL_MD = "---\ndescription: Compiled skill\n---\nBundled body.";

describe("manifest-backed skill loading", () => {
  it("rejects a bundled skill entry that carries a stray installer field", () => {
    const content = `base_default_hash: ${"a".repeat(64)}\n${BUNDLED_SKILL_MD}`;

    expect(() => loadSkillDefinitions({ roots: [], bundledEntries: [["compiled/SKILL.md", content]] })).toThrow('Bundled skill "compiled"');
  });

  it("loads a shipped module bundle from the release manifest alone, with the identity and bundle of its source tree", async () => {
    const lanes = await collectModuleSkillPackageFiles();
    for (const { id, root } of shippedDefinitionBundles()) {
      const bundled = { authority: "bundled", reach: "global", sourceKind: "module", bundle: id } as const;
      const source = loadSkillDefinitions({ roots: [{ ...bundled, dir: join(root, "skills") }] });
      const release = loadSkillDefinitions({ roots: [{ ...bundled, dir: join(TMP, "absent", id), manifest: Object.entries(lanes[id] ?? {}) }] });

      expect([...release.skills.keys()].toSorted()).toEqual([...source.skills.keys()].toSorted());
      for (const [skillId, pkg] of source.bundledCorpus) expect(release.bundledCorpus.get(skillId)?.packageIdentity).toEqual(pkg.packageIdentity);
      for (const skill of release.skills.values()) expect(skill.source.bundle).toBe(id);
    }
    const shipped = new Set(Object.values(lanes).flatMap((files) => Object.keys(files).map((path) => path.slice(0, path.indexOf("/")))));
    expect([...shipped]).toEqual(expect.arrayContaining(["workflow-authoring", "experiment-charter", "experiment-finalize"]));
    expect(shipped.has("typescript-bun")).toBe(false);
  });

  it("rejects a manifest key that is not <package>/<path>", () => {
    expect(() =>
      loadSkillDefinitions({ roots: [], bundledEntries: [["SKILL.md", BUNDLED_SKILL_MD]] }),
    ).toThrow("<package>/<path>");
  });
});
