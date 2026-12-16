import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createSessionManager } from "../../../../src/orchestration/session/manager";
import { readStoredSession } from "./_session-metadata-test-helpers";
import { cleanupTmpRoot, finalizeTestSessionDeletion, makeDeps, makeDepsWithStore, makeTmpDir } from "./_session-manager-fixtures";

afterEach(cleanupTmpRoot);

describe("Session lifecycle", () => {
  it("preserves each session's state across managers and restores its directory on reactivation", async () => {
    const baseDir = makeTmpDir();
    const mgr = createSessionManager(makeDeps(baseDir));

    const id1 = await mgr.createChat({ name: "X" });
    const id2 = await mgr.createChat({ name: "Y" });
    await mgr.updateLifecycleState(id1, "inactive");

    const reopened = createSessionManager(makeDeps(baseDir));
    const { sessions } = await reopened.listMetadata();
    expect(Object.fromEntries(sessions.map(({ id, lifecycleState }) => [id, lifecycleState]))).toEqual({
      [id1]: "inactive",
      [id2]: "active",
    });

    const dir = path.join(baseDir, ".flywheel", "sessions", id1);
    fs.rmSync(dir, { recursive: true, force: true });
    await reopened.updateLifecycleState(id1, "active");
    expect((await readStoredSession(id1, baseDir))!.lifecycleState).toBe("active");
    expect(fs.existsSync(path.join(dir, "owner.pid"))).toBe(true);
  });
});

describe("Session deletion", () => {
  it("empties the deleted session's in-flight state and only that session's", async () => {
    const projectRoot = makeTmpDir();
    const { deps, store } = makeDepsWithStore(projectRoot);
    const mgr = createSessionManager(deps);
    const doomed = await mgr.createChat({ name: "Doomed" });
    const survivor = await mgr.createChat({ name: "Survivor" });

    store.putInFlight(doomed, "file.mutation", "m1", { path: "/scratch/a.ts" });
    store.putInFlight(doomed, "chat.queued_user_input", "q1", { text: "hello" });
    store.putInFlight(survivor, "file.mutation", "m2", { path: "/scratch/b.ts" });

    await finalizeTestSessionDeletion(mgr, doomed);

    // A deleted session has no operation left to resume: a surviving cell
    // would make the workspace recovery sweep append facts to its aggregate.
    expect(store.readInFlight(doomed, "file.mutation")).toHaveLength(0);
    expect(store.readInFlight(doomed, "chat.queued_user_input")).toHaveLength(0);
    expect(store.readInFlight(survivor, "file.mutation")).toHaveLength(1);
  });
});
