import { afterEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { planSkillMutation, storeRootDirs } from "../../../src/orchestration/modules/learning/skills/skill-mutation-plan.js";
import {
  activeOperationIds,
  manifestPath,
  proposalPath,
  quarantineDir,
  readProposalRecordsQuarantiningUnusable,
  type ProposalRecord,
} from "../../../src/orchestration/modules/learning/skills/skill-operation-manifest.js";
import type { SkillMutationPlan, SkillStoreConfig } from "../../../src/orchestration/modules/learning/skills/skill-store-types.js";
import { publishSkillRevision } from "../../../src/workflows/skills/skill-schema.js";

const TMP = join(tmpdir(), `flywheel-operation-record-boundaries-${process.pid}-${Date.now()}`);
const GLOBAL_ROOT = join(TMP, "skills");
const CWD = join(TMP, "project");
const HOME = join(TMP, "home");
const CONFIG: SkillStoreConfig = {
  projectRoot: CWD,
  userDataRoot: join(HOME, ".flywheel"),
  registry: () => publishSkillRevision(1, new Map()),
};

function recordId(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

function currentPlan(name: string): SkillMutationPlan {
  const planned = planSkillMutation(CONFIG, { kind: "user" }, {
    kind: "save",
    name,
    description: `Use for ${name}.`,
    body: "Body.",
    reach: "global",
  });
  if (planned.kind !== "planned") throw new Error(`the harness could not plan a global save: ${planned.error}`);
  return planned.plan;
}

const roots = storeRootDirs(CONFIG);

function proposalRecord(plan: SkillMutationPlan): ProposalRecord {
  return {
    version: 1,
    proposalId: plan.proposalId,
    createdAt: Date.now(),
    globalStoreDir: roots.user,
    projectStoreDir: roots.project,
    plan,
  };
}

/** One more valid proposal than the area bound admits, and the id the ascending
 *  walk reaches last, which is the excess one. */
function writeExcessProposals(): string {
  const ids: string[] = [];
  mkdirSync(dirname(proposalPath(roots.user, recordId(0))), { recursive: true });
  for (let index = 0; index <= 512; index += 1) {
    const plan = currentPlan(`occupied-${index}`);
    const path = proposalPath(roots.user, plan.proposalId);
    writeFileSync(path, JSON.stringify(proposalRecord(plan)));
    ids.push(plan.proposalId);
  }
  const excess = ids.sort().at(-1);
  if (!excess) throw new Error("expected proposals");
  return excess;
}

function writeLinkedFiles(paths: readonly string[]): void {
  const first = paths[0];
  if (!first) return;
  writeFileSync(first, "{}");
  for (const path of paths.slice(1)) linkSync(first, path);
}

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("skill operation manifest scale boundaries", () => {
  test("unrelated entries cannot trip the record bound or hide a record", () => {
    const manifest = manifestPath(GLOBAL_ROOT, recordId(7));
    const area = dirname(manifest);
    mkdirSync(area, { recursive: true });
    writeLinkedFiles(Array.from({ length: 513 }, (_, index) => join(area, `junk-${index}.json`)));
    writeFileSync(manifest, "{}");

    expect(activeOperationIds(GLOBAL_ROOT)).toEqual([recordId(7)]);
  });

  test("recovers despite blocked quarantine and moves the excess proposal on retry", () => {
    const excess = writeExcessProposals();
    const quarantine = dirname(quarantineDir(roots.user, "record.json"));
    writeFileSync(quarantine, "blocked");

    expect(readProposalRecordsQuarantiningUnusable(roots.user)).toHaveLength(512);
    expect(existsSync(proposalPath(roots.user, excess))).toBe(true);

    unlinkSync(quarantine);
    expect(readProposalRecordsQuarantiningUnusable(roots.user)).toHaveLength(512);
    expect(existsSync(proposalPath(roots.user, excess))).toBe(false);
    expect(readdirSync(quarantine)).toEqual([expect.stringContaining(excess)]);
  });
});
