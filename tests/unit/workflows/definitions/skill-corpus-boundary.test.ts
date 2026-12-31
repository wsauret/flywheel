import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { createProjectDefinitionRegistry } from "../../../../src/workflows/definitions/definition-registry.js";
import { DEVELOPMENT_MODULES } from "../../../../src/orchestration/development-modules.js";
import { bashModule } from "../../../../src/orchestration/modules/bash/module.js";
import { installedDefinitionBundles } from "../../../../src/orchestration/module-contract/module-catalog.js";
import {
  skillPackageManifestIdentity,
  publishSkillRevision,
  type BundledSkillPackage,
} from "../../../../src/workflows/skills/skill-schema.js";
import { testDirectories, fileTemporaryDirectory } from "../../../helpers/directories.js";

const TMP = fileTemporaryDirectory("flywheel-skill-corpus-boundary-test-");
const USER_ROOT = join(TMP, "skills");
const PROJECT_ROOT = join(TMP, "project");

function bundled(id: string, sourceKind: "agent" | "module", sha256: string, bytes: number): BundledSkillPackage {
  return {
    id,
    sourceKind,
    authority: "bundled",
    files: [],
    packageIdentity: { sha256, bytes },
  };
}

/** The corpus identity that a published revision records. */
function corpusIdentity(corpus: ReadonlyMap<string, BundledSkillPackage>) {
  return publishSkillRevision(1, new Map(), corpus).bundledCorpusIdentity;
}

describe("production core skill boundary", () => {
  it("identifies bundled packages in canonical id order", () => {
    const left = bundled("zeta", "module", "b".repeat(64), 12);
    const right = bundled("alpha", "agent", "a".repeat(64), 7);

    const first = corpusIdentity(new Map([[left.id, left], [right.id, right]]));
    const reordered = corpusIdentity(new Map([[right.id, right], [left.id, left]]));
    const changed = corpusIdentity(new Map([
      [right.id, { ...right, packageIdentity: { ...right.packageIdentity, bytes: 8 } }],
      [left.id, left],
    ]));

    expect(first).toEqual(reordered);
    expect(first).toEqual({ version: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: 19 });
    expect(skillPackageManifestIdentity([
      { id: right.id, packageIdentity: right.packageIdentity },
      { id: left.id, packageIdentity: left.packageIdentity },
    ])).toEqual(first);
    expect(changed.sha256).not.toBe(first.sha256);
  });

  it("publishes an immutable core manifest that excludes installed module packages", () => {
    const revision = createProjectDefinitionRegistry({
      ...testDirectories(PROJECT_ROOT),
      skillRoots: [{ dir: USER_ROOT, owned: true, reach: "global" }],
      bundles: installedDefinitionBundles([bashModule, ...DEVELOPMENT_MODULES]),
    }).skills();

    expect([...revision.corePackages.keys()].sort()).toEqual([
      "code-review", "code-review-method", "codebase-orientation", "data-integrity-review-principles", "design", "design-by-experiment", "elegance-review-principles",
      "implementation", "implementation-planning", "interface-design", "mechanism-verification", "page-design", "performance-review-principles", "plan-review",
      "research", "root-cause-analysis", "security-review-principles", "surface-mapping",
      "systematic-debugging", "test-driven-development", "uat", "verification",
    ]);
    expect(revision.coreManifest.map(({ id }) => id)).toEqual([...revision.corePackages.keys()].sort());
    expect(revision.coreManifest.every((entry) => Object.isFrozen(entry))).toBe(true);
    expect(Object.isFrozen(revision.coreManifest)).toBe(true);
    expect("set" in revision.corePackages).toBe(false);
    for (const [id, bundle] of [["effect-lifecycle", "development"], ["worktree-lifecycle", "bash"], ["ship", "bash"]] as const) {
      const skill = revision.skills.get(id);
      expect(skill?.source.kind === "filesystem" ? skill.source.bundle : undefined).toBe(bundle);
      expect(revision.bundledCorpus.get(id)?.sourceKind).toBe("module");
    }
  });

  it("changes the core identity for core edits but not module edits", () => {
    const agent = bundled("core", "agent", "a".repeat(64), 7);
    const moduleOwned = { ...agent, id: "bundle", sourceKind: "module" as const };
    const first = publishSkillRevision(1, new Map(), new Map([[agent.id, agent], [moduleOwned.id, moduleOwned]]));
    const moduleChanged = publishSkillRevision(2, new Map(), new Map([
      [agent.id, agent],
      [moduleOwned.id, { ...moduleOwned, packageIdentity: { sha256: "b".repeat(64), bytes: 8 } }],
    ]));
    const coreChanged = publishSkillRevision(3, new Map(), new Map([
      [agent.id, { ...agent, packageIdentity: { sha256: "c".repeat(64), bytes: 9 } }],
      [moduleOwned.id, moduleOwned],
    ]));

    expect(moduleChanged.bundledCorpusIdentity.sha256).not.toBe(first.bundledCorpusIdentity.sha256);
    expect(moduleChanged.coreIdentity).toEqual(first.coreIdentity);
    expect(coreChanged.coreIdentity.sha256).not.toBe(first.coreIdentity.sha256);
  });
});
