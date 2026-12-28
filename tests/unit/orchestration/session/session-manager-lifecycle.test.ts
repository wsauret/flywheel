import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import type { DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log";
import { Log } from "../../../../src/infra/diagnostics/log";
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store";
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { createSessionManager, type SessionMetadataChange } from "../../../../src/orchestration/session/manager";
import { readStoredSession } from "./_session-metadata-test-helpers";
import { removeOwnerPid } from "../../../../src/orchestration/session/pid-lock";
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer";
import { recoverProject } from "../../../helpers/project-recovery.js";
import { testDirectories, projectFolders } from "../../../helpers/directories.js";
import { cleanupTmpRoot, finalizeTestSessionDeletion, makeDeps, makeDepsWithStore, makeTmpDir, publishTestWorkflow, startTestWorkflowMember } from "./_session-manager-fixtures";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

afterEach(() => {
  cleanupTmpRoot();
});

// Counts persisted lifecycle facts so a TOCTOU race (two transitions both
// validating against the same stale snapshot) surfaces as a duplicate append.
function readLifecycleChangeCount(id: string, baseDir: string): number {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
  try {
    return store.read({ aggregateId: `session:${id}`, types: ["session.lifecycle.changed"] }).length;
  } finally {
    store.close();
  }
}

async function commitUserTurn(baseDir: string, store: LocalSqliteEventStore, sessionId: string): Promise<void> {
  const session = await readStoredSession(sessionId, baseDir);
  if (!session || session.kind !== "chat") throw new Error(`Expected chat session: ${sessionId}`);
  const writer = createConversationTreeWriterController({
    conversationId: session.conversationId,
    sessionId,
    ...projectFolders(baseDir),
    store: asAsyncEventReadSurface(store),
    projectionReader: asAsyncEventReadSurface(store),
    writer: asAsyncEventWriter(store),
  });
  try {
    await writer.commitUserTurn("hello");
  } finally {
    await writer.dispose();
  }
}

// ---------------------------------------------------------------------------
// updateLifecycleState()
// ---------------------------------------------------------------------------

describe("SessionManager.updateLifecycleState()", () => {
  it("publishes each lifecycle change to the catalog and notifies only the changed session", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));
    const changes: SessionMetadataChange[] = [];
    mgr.subscribe((change) => changes.push(change));

    const id = await mgr.createChat({ name: "Test" });
    expect((await mgr.listMetadata()).sessions).toMatchObject([{ id, lifecycleState: "active" }]);
    changes.length = 0;
    await mgr.updateLifecycleState(id, "inactive");
    expect((await mgr.listMetadata()).sessions).toMatchObject([{ id, lifecycleState: "inactive" }]);
    expect(changes).toEqual([{ kind: "changed", sessionIds: [id] }]);

    changes.length = 0;
    await mgr.updateLifecycleState(id, "active");
    expect((await mgr.listMetadata()).sessions).toMatchObject([{ id, lifecycleState: "active" }]);
    expect(changes).toEqual([{ kind: "changed", sessionIds: [id] }]);
  });

  it("throws when session does not exist", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));

    await expect(mgr.updateLifecycleState("non-existent", "inactive")).rejects.toThrow("Session not found: non-existent");
  });

  it("converges under concurrent transitions from the same state", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));

    const id = await mgr.createChat({ name: "Test" });
    // Two concurrent active->inactive transitions: the loser is a noop, not a
    // second append. The atomic store transition prevents both from validating
    // against the same stale "active" snapshot.
    await Promise.all([
      mgr.updateLifecycleState(id, "inactive"),
      mgr.updateLifecycleState(id, "inactive"),
    ]);

    expect((await readStoredSession(id, baseDir))!.lifecycleState).toBe("inactive");
    const lifecycleFacts = readLifecycleChangeCount(id, baseDir);
    expect(lifecycleFacts).toBe(1);
  });

  it("transitions recoverable metadata after strict replay quarantines it", async () => {
    const baseDir = makeTmpDir()
    const { deps, store } = makeDepsWithStore(baseDir)
    const manager = createSessionManager(deps)
    const id = await manager.createChat({ name: "Recoverable", initialState: "active" })
    store.append({
      aggregateId: `session:${id}`,
      type: "session.auth.profile.selected",
      version: 1,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId: id,
      payload: { authProfileId: "work" },
      payloadJson: "{{not-json",
    })

    await manager.updateLifecycleState(id, "inactive")

    expect(await manager.read(id)).toMatchObject({ lifecycleState: "inactive" })
    expect((await manager.listForIds([id])).errors).toEqual([
      expect.objectContaining({ sessionId: id, scope: "metadata" }),
    ])
  })

  it("re-claims owner.pid when activating an already-active session (noop transition)", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));

    // A hard-killed owner leaves metadata "active" with no (or a dead)
    // owner.pid; the next activation is a noop transition but must still
    // claim the ephemeral probe, or reconcile reads treat the session as
    // ownerless and adopt an in-flight turn's provisionals.
    const id = await mgr.createChat({ name: "Test" });
    removeOwnerPid(id, projectStateDir(baseDir));

    await mgr.updateLifecycleState(id, "active");

    const pidPath = path.join(baseDir, ".flywheel", "sessions", id, "owner.pid");
    expect(fs.readFileSync(pidPath, "utf-8").split(" ")[0]).toBe(String(process.pid));
  });
});

// ---------------------------------------------------------------------------
// deletion finalization
// ---------------------------------------------------------------------------

describe("SessionManager deletion finalization", () => {
  it("does not throw for non-existent session (no files to delete)", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));

    await expect(finalizeTestSessionDeletion(mgr, "non-existent")).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Lifecycle repair
// ---------------------------------------------------------------------------

describe("lifecycle repair on project open", () => {
  it("deactivates a stale chat and workflow member that will not continue and logs only session ids", async () => {
    const baseDir = makeTmpDir();
    const { deps, store } = makeDepsWithStore(baseDir);
    const mgr = createSessionManager(deps);

    const id = await mgr.createChat({ name: "Chat Session" });
    await commitUserTurn(baseDir, store, id);
    removeOwnerPid(id, projectStateDir(baseDir)); // simulate crashed process

    const before = await readStoredSession(id, baseDir);
    expect(before!.lifecycleState).toBe("active");

    const workflowId = await publishTestWorkflow(mgr, { workflowDefinitionId: "plans/work.md", name: "Work" });
    const workId = await startTestWorkflowMember(mgr, store, workflowId);
    await mgr.updateLifecycleState(workId, "active");
    removeOwnerPid(workId, projectStateDir(baseDir));
    const records: DebugLogRecordInput[] = [];
    await Log.init({ forward: (record) => { records.push(record); } });
    let recovered: Awaited<ReturnType<typeof recoverProject>>;
    try {
      recovered = await recoverProject({ directories: testDirectories(baseDir), reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) });
    } finally {
      await Log.closeGlobal();
    }
    expect(recovered.sessionIds.sort()).toEqual([id, workId].sort());
    expect(recovered.degraded).toEqual([]);
    expect((await readStoredSession(workId, baseDir))?.lifecycleState).toBe("inactive");

    const after = await readStoredSession(id, baseDir);
    expect(after!.lifecycleState).toBe("inactive");
    // The session name is a title the person or the model wrote, so the
    // record names the session by id only.
    expect(records).toContainEqual(expect.objectContaining({ type: "log.info", sessionId: id, payload: expect.objectContaining({ service: "project-state-recovery", message: "owed session recovered" }) }));
    expect(JSON.stringify(records)).not.toContain("Chat Session");
  });

  it("pauses a blank chat only once after its owner dies and leaves orphan directories alone", async () => {
    const baseDir = makeTmpDir();
    const { deps, store } = makeDepsWithStore(baseDir);
    const mgr = createSessionManager(deps);
    const recover = () => recoverProject({ directories: testDirectories(baseDir), reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) }, true);
    const sessionsDir = path.join(baseDir, ".flywheel", "sessions");
    const orphanDir = path.join(sessionsDir, "orphan");
    fs.mkdirSync(path.join(orphanDir, "handoffs"), { recursive: true });

    const validId = await mgr.createChat({ name: "New session" });
    expect((await readStoredSession(validId, baseDir))!.lifecycleState).toBe("active");

    removeOwnerPid(validId, projectStateDir(baseDir)); // simulate crashed process

    expect(await recover()).toEqual({ sessionIds: [validId], degraded: [] });
    expect((await readStoredSession(validId, baseDir))!.lifecycleState).toBe("inactive");

    expect(await recover()).toEqual({ sessionIds: [], degraded: [] });
    expect((await readStoredSession(validId, baseDir))!.lifecycleState).toBe("inactive");
    expect(fs.existsSync(orphanDir)).toBe(true);
  });
});
