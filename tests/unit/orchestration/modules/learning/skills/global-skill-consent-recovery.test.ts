/** The global mutation protocol across crashes, in one process.
 *
 *  Every operation here is planned by the production path. A recovery test
 *  reconciles the manifest the crash left, the way the next process to read the
 *  shared global store does. The race between two real processes is in the
 *  integration tier. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { isRecord } from "../../../../../../src/infra/guards/record.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js";
import { reconcileGlobalSkillOperations } from "../../../../../../src/orchestration/modules/learning/skills/global-skill-mutation.js";
import { openPendingAudit, reconcilePendingAudits } from "../../../../../../src/orchestration/modules/learning/skills/learning-journal.js";
import {
  manifestPath,
  quarantineDir,
  readOperationManifest,
  rollbackDir,
  stagingDir,
  type OperationManifest,
  type OperationState,
} from "../../../../../../src/orchestration/modules/learning/skills/skill-operation-manifest.js";
import { skillOperationTransitionedFact } from "../../../../../../src/workflows/skills/skill-facts.js";
import type { SkillMutation } from "../../../../../../src/orchestration/modules/learning/skills/skill-store-types.js";
import { SKILL_FILE, SKILL_LIMITS } from "../../../../../../src/workflows/skills/skill-schema.js";
import { createGlobalSkillHarness, type GlobalSkillHarness } from "../../../../../helpers/global-skill-operations.js";
import { projectFolders } from "../../../../../helpers/directories.js";

// A manifest names its directories canonically, and recovery compares them
// canonically, so the fixture root is symlink-resolved (on macOS the temporary
// directory is a link under /private) before any path is derived from it.
const TMP = join(realpathSync(tmpdir()), `flywheel-global-consent-process-${randomUUID()}`);
const CWD = join(TMP, "project");
const HOME = join(TMP, "home");
// The directory authorities of this fixture's project and account state (ARCH-DIRECTORIES-001).
const DIRS = { ...projectFolders(CWD), accountHome: HOME, userDataRoot: join(HOME, ".flywheel") };
const DB = join(TMP, "flywheel.sqlite");
const SESSION = "sess-process";
const NAME = "global-notes";
const CALL = "call-1";

const MUTATION: SkillMutation = {
  kind: "save",
  name: NAME,
  description: "Use for global notes, revised.",
  body: "Revised body.",
};

/** A second mutation of the same package, planned against the same pre-state,
 *  so publishing both would union two states nobody asked for. */
const RIVAL: SkillMutation = { ...MUTATION, body: "Rival body." };

let harness: GlobalSkillHarness;

function globalRoot(): string {
  return harness.globalRoot;
}

function packageDir(): string {
  return join(globalRoot(), NAME);
}

function installedBody(): string {
  return readFileSync(join(packageDir(), SKILL_FILE), "utf8");
}

function installGlobalSkill(body: string): void {
  mkdirSync(packageDir(), { recursive: true });
  writeFileSync(join(packageDir(), SKILL_FILE), `---\ndescription: Use for global notes.\nmanaged: flywheel\n---\n${body}\n`);
}

/** Copy the prepared package the manifest carries into one directory, the way
 *  a staged or already published operation holds it. */
function writePackageInto(dir: string, manifest: OperationManifest): void {
  for (const file of manifest.plan.outcome.package.files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

function preparedSkillFile(manifest: OperationManifest): string {
  const file = manifest.plan.outcome.package.files.find((candidate) => candidate.path === SKILL_FILE);
  if (!file) throw new Error("the prepared package carries no SKILL.md");
  return file.content;
}

/** Hide the live package where a swap hides it, inside its own store. The
 *  hidden copy is the package the mutation replaces, so a rollback restores
 *  exactly the bytes that were installed. */
function hideLivePackage(operationId: string): void {
  const hidden = rollbackDir(globalRoot(), operationId);
  mkdirSync(dirname(hidden), { recursive: true });
  renameSync(packageDir(), hidden);
}

/** The entries of the shared audit outbox, which every writer of this store
 *  replays in journal order. */
function auditOutbox(): readonly string[] {
  const dir = join(globalRoot(), ".operations", "audit");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function flushAuditOutbox(): Promise<number> {
  return reconcilePendingAudits({
    storeDir: globalRoot(),
    workspace: harness.config.projectRoot,
    writer: harness.writer,
    reader: asAsyncEventReadSurface(harness.store),
  });
}

/** Journal the evidence of one transition the way the protocol journals it:
 *  durable before the manifest write that commits it. */
function journalTransition(manifest: OperationManifest, state: OperationState, transition: number): void {
  openPendingAudit({
    storeDir: globalRoot(),
    workspace: harness.config.projectRoot,
    fact: skillOperationTransitionedFact({
      operationId: manifest.operationId,
      proposalId: manifest.plan.proposalId,
      name: NAME,
      reach: "global",
      state,
    }),
    intended: { kind: "operation", operationId: manifest.operationId, transition },
  });
}

function quarantined(): readonly string[] {
  // Any label resolves the store's one quarantine area.
  const dir = dirname(quarantineDir(globalRoot(), "probe"));
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** Leave one mutation in the state a crash mid-protocol would have left. */
function interrupted(mutation: SkillMutation, state: "claimed" | "staged" | "hidden" | "published", toolUseId = CALL): OperationManifest {
  return harness.interrupt(mutation, toolUseId, state);
}

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(CWD, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  harness = createGlobalSkillHarness({ directories: DIRS, dbPath: DB, sessionId: SESSION });
  installGlobalSkill("Alpha.");
});

afterEach(() => {
  harness.close();
  rmSync(TMP, { recursive: true, force: true });
});

describe("recovery finishes the operation a crash interrupted", () => {
  it("stages and publishes a claimed operation", () => {
    const manifest = interrupted(MUTATION, "claimed");

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Revised body.");
    expect(harness.manifest(manifest.operationId).state).toBe("completed");
    expect(existsSync(stagingDir(globalRoot(), manifest.operationId))).toBe(false);
    expect(existsSync(rollbackDir(globalRoot(), manifest.operationId))).toBe(false);
  });

  it("publishes a staged operation and repeats without republishing it", () => {
    const manifest = interrupted(MUTATION, "staged");
    writePackageInto(stagingDir(globalRoot(), manifest.operationId), manifest);

    reconcileGlobalSkillOperations(globalRoot());
    const published = statSync(packageDir()).ino;
    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Revised body.");
    // The repeat reads terminal evidence: the published directory is the very
    // same one, never a second rename into place.
    expect(statSync(packageDir()).ino).toBe(published);
    expect(existsSync(stagingDir(globalRoot(), manifest.operationId))).toBe(false);
  });

  it("publishes the staged copy of a hidden operation and clears the hidden one", () => {
    const manifest = interrupted(MUTATION, "hidden");
    writePackageInto(stagingDir(globalRoot(), manifest.operationId), manifest);
    hideLivePackage(manifest.operationId);

    // A hidden operation exposes no package to the registry at all.
    expect(existsSync(packageDir())).toBe(false);

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Revised body.");
    expect(existsSync(rollbackDir(globalRoot(), manifest.operationId))).toBe(false);
    expect(harness.manifest(manifest.operationId).state).toBe("completed");
  });

  it("cleans up after a published operation without touching the package", () => {
    const manifest = interrupted(MUTATION, "published");
    hideLivePackage(manifest.operationId);
    writePackageInto(packageDir(), manifest);
    const published = statSync(packageDir()).ino;

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Revised body.");
    expect(statSync(packageDir()).ino).toBe(published);
    expect(existsSync(rollbackDir(globalRoot(), manifest.operationId))).toBe(false);
    expect(existsSync(stagingDir(globalRoot(), manifest.operationId))).toBe(false);
    expect(harness.manifest(manifest.operationId).state).toBe("completed");
  });

  it("restores the hidden package when staging is lost and audits only the refusal", async () => {
    const manifest = interrupted(MUTATION, "hidden");
    hideLivePackage(manifest.operationId);
    journalTransition(manifest, "completed", manifest.transition + 5);

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Alpha.");
    expect(existsSync(rollbackDir(globalRoot(), manifest.operationId))).toBe(false);
    const terminal = harness.manifest(manifest.operationId);
    expect(terminal.state).toBe("refused");
    expect(terminal.outcomeDetail).toContain("staged copy");

    // The refusal proves the pending completion can never commit.
    expect(await flushAuditOutbox()).toBe(1);
    expect(auditOutbox()).toEqual([]);
    expect(harness.auditedTransitions()).toEqual(["refused"]);
  });

  describe("an archive over an older archived copy", () => {
    const archiveDir = () => join(globalRoot(), ".archive");
    const archivedBody = (name: string) => readFileSync(join(archiveDir(), name, SKILL_FILE), "utf8");

    beforeEach(() => {
      mkdirSync(join(archiveDir(), NAME), { recursive: true });
      writeFileSync(join(archiveDir(), NAME, SKILL_FILE), "---\ndescription: Older copy.\nmanaged: flywheel\n---\nOlder.\n");
    });

    it("keeps both copies when a hidden operation resumes", () => {
      const manifest = interrupted({ kind: "archive", name: NAME }, "hidden");
      writePackageInto(stagingDir(globalRoot(), manifest.operationId), manifest);
      hideLivePackage(manifest.operationId);

      reconcileGlobalSkillOperations(globalRoot());

      expect(harness.manifest(manifest.operationId).state).toBe("completed");
      expect(archivedBody(NAME)).toContain("Alpha.");
      const older = readdirSync(archiveDir()).filter((name) => name.startsWith(`${NAME}.`));
      expect(older.map(archivedBody)).toEqual([expect.stringContaining("Older.")]);
    });

    it("does not take the older copy for the result when the live package is gone", () => {
      const manifest = interrupted({ kind: "archive", name: NAME }, "claimed");
      rmSync(packageDir(), { recursive: true });

      reconcileGlobalSkillOperations(globalRoot());

      expect(harness.manifest(manifest.operationId).state).toBe("refused");
      expect(archivedBody(NAME)).toContain("Older.");
    });
  });
});

describe("an operation is applied exactly once", () => {
  it("replays terminal evidence instead of publishing or auditing again", async () => {
    const plan = harness.plan(MUTATION);

    const first = await harness.publish(plan, CALL);
    const published = statSync(packageDir()).ino;
    const audited = [...harness.auditedTransitions()];
    const replay = await harness.publish(plan, CALL);

    expect(first).toMatchObject({ kind: "written" });
    expect(replay).toMatchObject({ kind: "written", replayed: true });
    // Only the stages after the opening are journalled.
    expect(audited).toEqual(["staged", "hidden", "published", "completed"]);
    expect(harness.auditedTransitions()).toEqual(audited);
    expect(statSync(packageDir()).ino).toBe(published);
    expect(harness.manifest(harness.operationId(plan.proposalId, CALL)).state).toBe("completed");
  });

  // Terminal evidence belongs to the call that produced it. A second call that
  // applies identical bytes is a different operation, so it applies its own
  // mutation instead of reading the first one's outcome.
  it("applies a second call of identical bytes instead of replaying the first", async () => {
    const plan = harness.plan(MUTATION);
    expect(await harness.publish(plan, "call-first")).toMatchObject({ kind: "written" });
    // The user puts the package back by hand, so the same change is planned
    // again and resolves to the same content-bound proposal identity.
    installGlobalSkill("Alpha.");
    const again = harness.plan(MUTATION);
    expect(again.proposalId).toBe(plan.proposalId);

    const second = await harness.publish(again, "call-second");

    expect(second).toMatchObject({ kind: "written" });
    expect(second.kind === "written" ? second.replayed : undefined).toBeUndefined();
    expect(installedBody()).toContain("Revised body.");
    const operations = ["call-first", "call-second"].map((toolUseId) => harness.operationId(plan.proposalId, toolUseId));
    expect(new Set(operations).size).toBe(2);
    for (const operationId of operations) expect(harness.manifest(operationId).state).toBe("completed");
  });

  it("refuses the second of two mutations of one package", () => {
    const first = interrupted(MUTATION, "claimed", "call-first");
    const second = interrupted(RIVAL, "claimed", "call-second");

    reconcileGlobalSkillOperations(globalRoot());

    const states = [first, second].map((manifest) => harness.manifest(manifest.operationId).state);
    expect([...states].sort()).toEqual(["completed", "refused"]);
    const winner = [first, second][states.indexOf("completed")];
    const loser = [first, second][states.indexOf("refused")];
    if (!winner || !loser) throw new Error("expected one winner and one loser");
    // The published bytes are exactly one prepared package, never the union.
    expect(installedBody()).toBe(preparedSkillFile(winner));
    expect(harness.manifest(loser.operationId).outcomeDetail).toContain("changed after this change was prepared");
  });
});

describe("audit evidence of a transition settles against the operation", () => {
  // The entry is durable before the manifest write it describes, so an operation
  // that has not committed the transition yet may be one write away from it.
  // Dropping the entry there would erase the evidence of a change that is about
  // to happen, and a later entry must not overtake it either.
  it("leaves an entry the operation has not committed yet, and records it once it has", async () => {
    const manifest = interrupted(MUTATION, "claimed");
    writePackageInto(stagingDir(globalRoot(), manifest.operationId), manifest);
    journalTransition(manifest, "staged", manifest.transition + 1);

    expect(await flushAuditOutbox()).toBe(0);
    expect(auditOutbox()).toHaveLength(1);
    expect(harness.auditedTransitions()).toEqual([]);

    reconcileGlobalSkillOperations(globalRoot());

    expect(await flushAuditOutbox()).toBeGreaterThan(0);
    expect(auditOutbox()).toEqual([]);
    // The operation committed the transition, so the entry is recorded once: the
    // operation's own entry for the same state carries the same identity.
    expect(harness.auditedTransitions()).toEqual(["staged", "hidden", "published", "completed"]);
  });
});

describe("a manifest that no longer proves its own claims authorizes nothing", () => {
  it("quarantines a tampered manifest and leaves the package installed", () => {
    const manifest = interrupted(MUTATION, "claimed");
    const path = manifestPath(globalRoot(), manifest.operationId);
    const tampered = readFileSync(path, "utf8").replace("Revised body.", "Injected body.");
    expect(tampered).not.toBe(readFileSync(path, "utf8"));
    writeFileSync(path, tampered);

    const read = readOperationManifest(globalRoot(), manifest.operationId);
    expect(read).toMatchObject({ kind: "unusable" });
    expect(read.kind === "unusable" ? read.reason : "").toContain("do not hash to the package identity");

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Alpha.");
    expect(existsSync(manifestPath(globalRoot(), manifest.operationId))).toBe(false);
    expect(quarantined()).toHaveLength(1);
  });

  it("quarantines a manifest whose plan carries a package over the byte bound", () => {
    const manifest = interrupted(MUTATION, "claimed");
    const path = manifestPath(globalRoot(), manifest.operationId);
    // A manifest is bytes another process wrote: the package it carries is
    // admitted by the same total a load and a write apply, before any of it is
    // put on the filesystem.
    writeFileSync(path, readFileSync(path, "utf8").replace("Revised body.", "x".repeat(SKILL_LIMITS.packageBytes + 1)));

    const read = readOperationManifest(globalRoot(), manifest.operationId);
    expect(read).toMatchObject({ kind: "unusable" });
    expect(read.kind === "unusable" ? read.reason : "").toContain(`over the ${SKILL_LIMITS.packageBytes}-byte admission limit`);

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Alpha.");
    expect(quarantined()).toHaveLength(1);
  });

  it("refuses a manifest whose path became a symbolic link", () => {
    const manifest = interrupted(MUTATION, "claimed");
    const path = manifestPath(globalRoot(), manifest.operationId);
    const elsewhere = join(TMP, "planted-manifest.json");
    renameSync(path, elsewhere);
    symlinkSync(elsewhere, path);

    const read = readOperationManifest(globalRoot(), manifest.operationId);

    expect(read).toMatchObject({ kind: "unusable" });
    expect(read.kind === "unusable" ? read.reason : "").toContain("symbolic link");
    expect(installedBody()).toContain("Alpha.");
  });
});

describe("a manifest that the current schema does not admit", () => {
  interface StoredRecord {
    [key: string]: unknown;
  }
  interface StoredManifest {
    readonly manifest: StoredRecord;
    readonly plan: StoredRecord;
  }

  function rewrite(path: string, change: (stored: StoredManifest) => void): void {
    const record: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(record) || !isRecord(record.plan)) throw new Error("the manifest holds no plan");
    change({ manifest: record, plan: record.plan });
    writeFileSync(path, JSON.stringify(record));
  }

  // Releases before v0.0.11 left version 1 manifests, and releases before
  // v0.1.2 left plans with a `warning`.
  it.each([
    { found: "version 1", reason: '["version"]', change: ({ manifest }: StoredManifest) => { manifest.version = 1; } },
    { found: "a plan warning", reason: '["plan"]["warning"]', change: ({ plan }: StoredManifest) => { plan.warning = "The catalog truncates the description."; } },
    { found: "no plan diff", reason: '["plan"]["diff"]', change: ({ plan }: StoredManifest) => { delete plan.diff; } },
  ])("quarantines an interrupted operation with $found without publishing it", ({ reason, change }) => {
    const manifest = interrupted(MUTATION, "claimed");
    const path = manifestPath(globalRoot(), manifest.operationId);
    rewrite(path, change);

    const read = readOperationManifest(globalRoot(), manifest.operationId);
    expect(read).toMatchObject({ kind: "unusable" });
    expect(read.kind === "unusable" ? read.reason : "").toContain(reason);

    reconcileGlobalSkillOperations(globalRoot());

    expect(installedBody()).toContain("Alpha.");
    expect(existsSync(path)).toBe(false);
    expect(quarantined()).toHaveLength(1);
  });

  it("refuses terminal replay without inventing an artifact", async () => {
    const plan = harness.plan(MUTATION);
    expect(await harness.publish(plan, CALL)).toMatchObject({ kind: "written" });
    const published = statSync(packageDir()).ino;
    const audited = [...harness.auditedTransitions()];
    rewrite(manifestPath(globalRoot(), harness.operationId(plan.proposalId, CALL), "terminal"), (stored) => { delete stored.plan.diff; });

    const replay = await harness.publish(plan, CALL);

    expect(replay).toMatchObject({ kind: "refused" });
    expect(replay.kind === "refused" ? replay.error : "").toContain('["plan"]["diff"]');
    expect(installedBody()).toContain("Revised body.");
    expect(statSync(packageDir()).ino).toBe(published);
    expect(harness.auditedTransitions()).toEqual(audited);
  });
});
