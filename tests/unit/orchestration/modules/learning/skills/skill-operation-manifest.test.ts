/** What names one operation, what the recovery walk of a shared global skill
 *  store is allowed to enumerate, and which persisted records decode. */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { planSkillMutation, storeRootDirs } from "../../../../../../src/orchestration/modules/learning/skills/skill-mutation-plan.js";
import {
  activeOperationIds,
  advanceOperationManifest,
  manifestPath,
  operationIdentity,
  OPENING_POINT,
  quarantineDir,
  quarantineManifest,
  readOperationManifest,
  writeOperationManifest,
  type OperationManifest,
} from "../../../../../../src/orchestration/modules/learning/skills/skill-operation-manifest.js";
import type { SkillMutationPlan, SkillStoreConfig } from "../../../../../../src/orchestration/modules/learning/skills/skill-store-types.js";
import { fileTemporaryDirectory, projectFolders } from "../../../../../helpers/directories.js";
import { publishSkillRevision } from "../../../../../../src/workflows/skills/skill-schema.js";

const TMP = fileTemporaryDirectory("flywheel-operation-records-");
const GLOBAL_ROOT = join(TMP, "skills");
const PROPOSAL = "a".repeat(64);

function recordId(seed: number): string {
  return seed.toString(16).padStart(64, "0");
}

/** The active area of one store: the directory that holds its manifests. */
function operationArea(globalRoot: string): string {
  return dirname(manifestPath(globalRoot, recordId(0)));
}

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("an operation is named by the call that authorized it", () => {
  it("separates the operation identity from the content-bound proposal identity", () => {
    const first = operationIdentity({ sessionId: "sess-1", interactionId: "ask-1" }, PROPOSAL);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(operationIdentity({ sessionId: "sess-1", interactionId: "ask-1" }, PROPOSAL)).toBe(first);
    // One call of one session applying one proposal is one operation.
    // Everything else is another operation, whichever field differs.
    expect(operationIdentity({ sessionId: "sess-1", interactionId: "ask-2" }, PROPOSAL)).not.toBe(first);
    expect(operationIdentity({ sessionId: "sess-2", interactionId: "ask-1" }, PROPOSAL)).not.toBe(first);
    expect(operationIdentity({ sessionId: "sess-1", interactionId: "ask-1" }, "b".repeat(64))).not.toBe(first);
    expect(first).not.toBe(PROPOSAL);
  });

  it("cannot be forged by moving a boundary between the fields", () => {
    expect(operationIdentity({ sessionId: "sess", interactionId: "1ask" }, PROPOSAL))
      .not.toBe(operationIdentity({ sessionId: "sess1", interactionId: "ask" }, PROPOSAL));
  });
});

describe("the recovery walk enumerates records, not directory entries", () => {
  it("returns the record ids of the area, ascending, and nothing else", () => {
    mkdirSync(operationArea(GLOBAL_ROOT), { recursive: true });
    const ids = [recordId(3), recordId(1), recordId(2)];
    for (const id of ids) writeFileSync(join(operationArea(GLOBAL_ROOT), `${id}.json`), "{}");
    // The area holds the working directories of the protocol beside its records,
    // and anything else the user or another tool left there.
    for (const dir of ["terminal", "staging", "rollback", "quarantine", "audit"]) {
      mkdirSync(join(operationArea(GLOBAL_ROOT), dir), { recursive: true });
    }
    writeFileSync(join(operationArea(GLOBAL_ROOT), "notes.txt"), "hand-written");
    writeFileSync(join(operationArea(GLOBAL_ROOT), "not-an-identity.json"), "{}");

    expect(activeOperationIds(GLOBAL_ROOT)).toEqual([...ids].sort());
  });

  it("reports absent and non-directory areas as having no records", () => {
    expect(activeOperationIds(GLOBAL_ROOT)).toEqual([]);
    expect(readOperationManifest(GLOBAL_ROOT, recordId(0))).toEqual({ kind: "absent" });

    mkdirSync(GLOBAL_ROOT, { recursive: true });
    writeFileSync(operationArea(GLOBAL_ROOT), "not a directory");

    expect(activeOperationIds(GLOBAL_ROOT)).toEqual([]);
    expect(readOperationManifest(GLOBAL_ROOT, recordId(0))).toEqual({ kind: "absent" });
  });
});

describe("persisted record verification and recovery", () => {
  const CWD = join(TMP, "project");
  const HOME = join(TMP, "home");
  const CONFIG: SkillStoreConfig = { ...projectFolders(CWD), userDataRoot: join(HOME, ".flywheel"), registry: () => publishSkillRevision(1, new Map()) };
  const ORIGIN = { sessionId: "sess-1", interactionId: "call-1" };

  function currentPlan(name: string = "global-notes"): SkillMutationPlan {
    const planned = planSkillMutation(CONFIG, { kind: "user" }, {
      kind: "save",
      name,
      description: `Use for ${name}.`,
      body: "Body of the package.",
      reach: "global",
    });
    if (planned.kind !== "planned") throw new Error(`the harness could not plan a global save: ${planned.error}`);
    return planned.plan;
  }

  function globalRoot(): string {
    return storeRootDirs(CONFIG).user;
  }

  it("reads no record through a linked area", () => {
    const manifest = manifestRecord(currentPlan("linked-area"), "completed", ORIGIN);
    const root = globalRoot();
    writeOperationManifest(root, { ...manifest, transition: 4 });
    expect(readOperationManifest(root, manifest.operationId).kind).toBe("ok");
    const area = dirname(manifestPath(root, manifest.operationId, "terminal"));
    const outside = join(TMP, "outside-terminal");
    renameSync(area, outside);
    symlinkSync(outside, area, process.platform === "win32" ? "junction" : "dir");

    expect(readOperationManifest(root, manifest.operationId).kind).not.toBe("ok");
  });

  it("leaves a refused record in place when the quarantine destination is linked", () => {
    const manifest = manifestRecord(currentPlan("linked-quarantine"), "claimed", ORIGIN);
    const root = globalRoot();
    writeOperationManifest(root, manifest);
    const path = manifestPath(root, manifest.operationId);
    const content = readFileSync(path);
    const outside = join(TMP, "outside-quarantine");
    mkdirSync(outside);
    symlinkSync(outside, dirname(quarantineDir(root, "record.json")), process.platform === "win32" ? "junction" : "dir");

    try {
      quarantineManifest(root, manifest.operationId, "refused");
    } catch {
      // The platform decides whether a linked destination reads as absent or as an error.
    }

    expect(readFileSync(path)).toEqual(content);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a record over the byte bound", () => {
    const manifest = manifestRecord({ ...currentPlan(), message: "x".repeat(4 * 1024 * 1024) }, "claimed", ORIGIN);
    writeOperationManifest(globalRoot(), manifest);

    const read = readOperationManifest(globalRoot(), manifest.operationId);
    expect(read.kind === "unusable" ? read.reason : "").toContain("byte bound");
  });

  function manifestRecord(plan: SkillMutationPlan, state: OperationManifest["state"], origin: typeof ORIGIN): OperationManifest {
    const roots = storeRootDirs(CONFIG);
    const now = Date.now();
    return {
      version: 2,
      state,
      operationId: operationIdentity(origin, plan.proposalId),
      transition: OPENING_POINT.transition,
      createdAt: now,
      updatedAt: now,
      globalStoreDir: roots.user,
      projectStoreDir: roots.project,
      origin,
      plan,
    };
  }

  it("owns legal operation transitions and their durable sequence", () => {
    const claimed = manifestRecord(currentPlan(), "claimed", ORIGIN);

    expect(advanceOperationManifest(claimed, "staged")).toMatchObject({ state: "staged", transition: 3 });
    expect(() => advanceOperationManifest(claimed, "hidden")).toThrow("Illegal skill operation transition");
  });

  it("accepts only state and transition pairs reachable from the legal graph", () => {
    const plan = currentPlan();
    const readPair = (state: OperationManifest["state"], transition: number, label: string) => {
      const origin = { ...ORIGIN, interactionId: `${label}-${state}-${transition}` };
      const manifest = { ...manifestRecord(plan, state, origin), transition };
      writeOperationManifest(globalRoot(), manifest);
      return readOperationManifest(globalRoot(), manifest.operationId);
    };
    const valid: ReadonlyArray<readonly [OperationManifest["state"], number]> = [
      ["claimed", 2], ["staged", 3], ["hidden", 4],
      ["published", 3], ["published", 5], ["completed", 4], ["completed", 6],
      ["refused", 3], ["refused", 5],
    ];
    const invalid: ReadonlyArray<readonly [OperationManifest["state"], number]> = [
      ["claimed", 1], ["claimed", 3], ["published", 4], ["completed", 5], ["refused", 4], ["claimed", 100],
    ];

    for (const [state, transition] of valid) expect(readPair(state, transition, "valid").kind).toBe("ok");
    for (const [state, transition] of invalid) expect(readPair(state, transition, "invalid").kind).toBe("unusable");
    expect(readPair("claimed", Number.MAX_SAFE_INTEGER + 1, "unsafe").kind).toBe("unusable");
  });
});
