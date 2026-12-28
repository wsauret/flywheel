import { beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectSkillLibrary, repairMovedPaths, type SkillFinding } from "../../../../src/workflows/skills/skill-health.js";
import { publishSkillRevision } from "../../../../src/workflows/skills/skill-schema.js";
import { loadSkillDefinitions, ownedSkillStoreDirs } from "../../../../src/workflows/skills/skills.js";
import { fileTemporaryDirectory, projectFolders } from "../../../helpers/directories.js";

const TMP = fileTemporaryDirectory("flywheel-skill-doctor-test-");
const PROJECT = join(TMP, "project");
const DIRS = { ...projectFolders(PROJECT), accountHome: join(TMP, "home"), userDataRoot: join(TMP, "home", ".flywheel") };

function writeSkill(id: string, body: string, references: ReadonlyMap<string, string> = new Map(), description = `Use for ${id} work.`): void {
  const dir = join(ownedSkillStoreDirs(DIRS).project, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\ndescription: "${description}"\nmanaged: flywheel\n---\n${body}\n`);
  for (const [path, content] of references) {
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function installedRevision() {
  const dirs = ownedSkillStoreDirs(DIRS);
  const load = loadSkillDefinitions({
    roots: [
      { authority: "external", dir: dirs.project, reach: "project", owned: true },
      { authority: "external", dir: dirs.user, reach: "global", owned: true },
    ],
  });
  return publishSkillRevision(1, load.skills);
}

function inspect(): readonly SkillFinding[] {
  return inspectSkillLibrary({ revision: installedRevision(), directories: DIRS });
}

const kinds = (findings: readonly SkillFinding[]): string[] => findings.map((finding) => finding.kind).sort();

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(join(PROJECT, "docs"), { recursive: true });
  mkdirSync(DIRS.userDataRoot, { recursive: true });
});

describe("inspectSkillLibrary", () => {
  it("accepts packaged paths, named references, and prose placeholders", () => {
    const dir = join(ownedSkillStoreDirs(DIRS).project, "healthy");
    writeSkill("healthy", "# Method\n\nRun `scripts/probe.ts` and read `references/detail.md` for `docs/guides/...`.", new Map([["references/detail.md", "Details."]]));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "probe.ts"), "probe");

    expect(inspect()).toEqual([]);
  });

  it("finds a reference the body never names, which no agent can reach", () => {
    writeSkill("orphaned", "# Method\n\nNothing points anywhere.", new Map([["references/lost.md", "Unused."]]));

    const finding = inspect().find((entry) => entry.kind === "reference-unreachable");
    expect(finding).toMatchObject({ kind: "reference-unreachable", skill: "orphaned", path: "references/lost.md" });
  });

  it("reports only missing skill targets", () => {
    writeSkill("live-sibling", "# Method\n\nBody.");
    writeSkill("pointer", "# Method\n\nLoad the `live-sibling` skill, then the `retired-skill` skill.");

    expect(inspect()).toMatchObject([{ kind: "skill-pointer-stale", skill: "pointer", target: "retired-skill" }]);
  });

  it("holds a bundled body that its readers need on every load to its own measured budget, and an external package of that id to the global one", () => {
    writeSkill("workflow-authoring", "# Method\n\n" + "word ".repeat(2_600));
    const bundled = loadSkillDefinitions({ roots: [{ authority: "bundled", dir: ownedSkillStoreDirs(DIRS).project, reach: "global", sourceKind: "agent" }] });
    const bundledFindings = inspectSkillLibrary({ revision: publishSkillRevision(1, bundled.skills), directories: DIRS, includeUnowned: true });

    expect(kinds(bundledFindings)).not.toContain("body-over-budget");
    expect(inspect().find((entry) => entry.kind === "body-over-budget")).toMatchObject({ skill: "workflow-authoring" });
  });

  it("measures a bundled body by its longest render, since no reader loads a block and its else branch together", () => {
    const branch = "word ".repeat(1_400);
    writeSkill("branched", `# Method\n\n{{if:type:advisor}}\n${branch}\n{{else}}\n${branch}\n{{end}}\n`);
    const bundled = loadSkillDefinitions({ roots: [{ authority: "bundled", dir: ownedSkillStoreDirs(DIRS).project, reach: "global", sourceKind: "agent" }] });
    const bundledFindings = inspectSkillLibrary({ revision: publishSkillRevision(1, bundled.skills), directories: DIRS, includeUnowned: true });

    expect(kinds(bundledFindings)).not.toContain("body-over-budget");
    expect(inspect().find((entry) => entry.kind === "body-over-budget")).toMatchObject({ skill: "branched" });
  });

  it("finds a heading used twice in one body, which hides content under the wrong one", () => {
    writeSkill("repeated", "## Verify\n\nOne.\n\n## Other\n\nTwo.\n\n## Verify\n\nThree.");

    expect(inspect().find((entry) => entry.kind === "duplicate-heading")).toMatchObject({ skill: "repeated", heading: "## Verify" });
  });

  it("separates what is broken from what is only worth a look", () => {
    writeSkill("mixed", "# Method\n\nRead `references/absent.md`.\n\n" + "word ".repeat(2_000));
    const findings = inspect();

    expect(findings).toHaveLength(2);
    expect(findings).toContainEqual(expect.objectContaining({ kind: "reference-dangling", severity: "broken", skill: "mixed", path: "references/absent.md" }));
    expect(findings).toContainEqual(expect.objectContaining({ kind: "body-crowded", severity: "smell" }));
  });
});

describe("repairMovedPaths", () => {
  it("rewrites a moved path in an installed package and leaves a linked package's source untouched", () => {
    writeFileSync(join(PROJECT, "docs", "moved-guide.md"), "guide");
    const body = "# Method\n\nRead `docs/guides/moved-guide.md` first.";
    writeSkill("installed", body);
    const source = join(TMP, "source", "linked");
    mkdirSync(source, { recursive: true });
    const sourceSkill = `---\ndescription: "Use for linked work."\n---\n${body}\n`;
    writeFileSync(join(source, "SKILL.md"), sourceSkill);
    symlinkSync(source, join(ownedSkillStoreDirs(DIRS).project, "linked"));
    const revision = installedRevision();

    const result = repairMovedPaths(inspectSkillLibrary({ revision, directories: DIRS, includeUnowned: true }), revision);

    expect(result.repaired).toMatchObject([{ kind: "path-stale", skill: "installed", path: "docs/guides/moved-guide.md", movedTo: "docs/moved-guide.md" }]);
    expect(result.linked.map((entry) => entry.skill)).toEqual(["linked"]);
    expect(readFileSync(join(ownedSkillStoreDirs(DIRS).project, "installed", "SKILL.md"), "utf8")).toContain("`docs/moved-guide.md`");
    expect(readFileSync(join(source, "SKILL.md"), "utf8")).toBe(sourceSkill);
  });

  it("returns a repair it cannot write with the error code instead of dropping it", () => {
    writeFileSync(join(PROJECT, "docs", "moved-guide.md"), "guide");
    writeSkill("locked", "# Method\n\nRead `docs/guides/moved-guide.md` first.");
    const file = join(ownedSkillStoreDirs(DIRS).project, "locked", "SKILL.md");
    const revision = installedRevision();
    chmodSync(file, 0o444);
    try {
      const result = repairMovedPaths(inspectSkillLibrary({ revision, directories: DIRS, includeUnowned: true }), revision);

      expect(result.repaired).toEqual([]);
      expect(result.failed.map(({ finding, errorKind }) => [finding.skill, finding.path, errorKind])).toEqual([["locked", "docs/guides/moved-guide.md", expect.stringMatching(/^E(ACCES|PERM)$/)]]);
    } finally {
      chmodSync(file, 0o644);
    }
  });
});
