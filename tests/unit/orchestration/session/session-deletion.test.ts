import { describe, it, expect, afterEach } from "bun:test";
import { CONTAINMENT_REFUSAL } from "../../../helpers/containment-refusal.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { readStoredSession } from "./_session-metadata-test-helpers";
import { createSessionManager } from "../../../../src/orchestration/session/manager";
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { cleanupTmpRoot, finalizeTestSessionDeletion, makeDeps, makeDepsWithStore, makeTmpDir } from "./_session-manager-fixtures";
import { writeArtifactBreadcrumb } from "../../../../src/orchestration/session/persistence/storage/session-artifacts";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { projectFolders } from "../../../helpers/directories.js";

afterEach(cleanupTmpRoot);

describe("SessionManager deletion finalization", () => {
  it("deletes active and inactive sessions independently, removing only their disposable trees", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));
    const inactive = await mgr.createChat({ name: "Inactive" });
    const active = await mgr.createChat({ name: "Active" });
    await mgr.updateLifecycleState(inactive, "inactive");
    expect((await mgr.listMetadata()).sessions).toHaveLength(2);

    const sessionDir = path.join(baseDir, ".flywheel", "sessions", active);
    fs.writeFileSync(path.join(sessionDir, "output.json"), "[]");
    const traceDir = path.join(baseDir, ".flywheel", "traces", active);
    fs.mkdirSync(traceDir, { recursive: true });
    const tracePath = path.join(traceDir, "trace.jsonl");
    const logPath = path.join(traceDir, "session.log");
    const eventStorePath = resolveEventStoreDbFile(projectStateDir(baseDir));
    fs.writeFileSync(tracePath, "{}\n");
    fs.writeFileSync(logPath, "session log\n");
    const breadcrumb = writeArtifactBreadcrumb({ stateDir: projectStateDir(baseDir), artifactScopeId: active, toolName: "search", content: "full output" });
    expect(fs.existsSync(breadcrumb)).toBe(true);

    await finalizeTestSessionDeletion(mgr, active);

    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(fs.readFileSync(tracePath, "utf8")).toBe("{}\n");
    expect(fs.readFileSync(logPath, "utf8")).toBe("session log\n");
    expect(fs.existsSync(eventStorePath)).toBe(true);
    expect(fs.existsSync(breadcrumb)).toBe(false);
    expect(fs.existsSync(path.join(baseDir, ".flywheel", "agent-outputs", active))).toBe(false);

    expect(await readStoredSession(inactive, baseDir)).toMatchObject({ lifecycleState: "inactive" });
    expect(await readStoredSession(active, baseDir)).toBeNull();
    expect((await mgr.listMetadata()).sessions.map(({ id }) => id)).toEqual([inactive]);

    await finalizeTestSessionDeletion(mgr, inactive);
    expect(await readStoredSession(inactive, baseDir)).toBeNull();
    expect((await mgr.listMetadata()).sessions).toEqual([]);
  });

  /** The tombstone and the disposable trees are one deletion in two durable
   *  steps, and only one order is recoverable. Trees first: a tombstone that
   *  landed first would strand trees no listed session names any more, while a
   *  session whose trees are gone is one a later start creates directories for
   *  again. */
  it("appends no tombstone when the session's disposable trees cannot be deleted", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));
    const id = await mgr.createChat({ name: "Test" });
    // A `sessions` component another writer replaced, which the deletion refuses
    // rather than following out of the project.
    const sessionsDir = path.join(baseDir, ".flywheel", "sessions");
    const moved = path.join(baseDir, "moved-sessions");
    fs.renameSync(sessionsDir, moved);
    fs.symlinkSync(moved, sessionsDir);

    await expect(finalizeTestSessionDeletion(mgr, id)).rejects.toThrow(CONTAINMENT_REFUSAL);

    expect((await mgr.listMetadata()).sessions.find((session) => session.id === id)).toBeTruthy();
    const verify = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
    try {
      expect(verify.read({ aggregateId: `session:${id}` }).map((event) => event.type)).not.toContain("session.deleted");
    } finally {
      verify.close();
    }
  });

  it("leaves the session durable when the tombstone cannot be appended after its trees are gone", async () => {
    const baseDir = makeTmpDir();
    const { store } = makeDepsWithStore(baseDir);
    // Reads keep working; only the tombstone append is refused, which is the
    // exact failure the delete contract describes.
    let refuseAppends = false;
    const failing: typeof store = {
      ...store,
      append: (event) => {
        if (refuseAppends) throw new Error("append refused");
        return store.append(event);
      },
      appendBatch: (events) => {
        if (refuseAppends) throw new Error("append refused");
        return store.appendBatch(events);
      },
    };
    const mgr = createSessionManager({ ...projectFolders(baseDir), executionCwd: baseDir, store: failing });
    const id = await mgr.createChat({ name: "Test" });
    const breadcrumb = writeArtifactBreadcrumb({ stateDir: projectStateDir(baseDir), artifactScopeId: id, toolName: "search", content: "full output" });
    refuseAppends = true;

    await expect(finalizeTestSessionDeletion(mgr, id)).rejects.toThrow("append refused");

    expect(fs.existsSync(path.join(baseDir, ".flywheel", "sessions", id))).toBe(false);
    expect(fs.existsSync(breadcrumb)).toBe(false);
    const verify = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
    try {
      const types = verify.read({ aggregateId: `session:${id}` }).map((event) => event.type);
      expect(types).toContain("session.created");
      expect(types).not.toContain("session.deleted");
    } finally {
      verify.close();
    }
  });
});
