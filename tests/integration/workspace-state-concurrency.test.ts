import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEventStoreDbFile } from "../../src/infra/platform/files/paths.js";
import { openWorkspaceState, prepareWorkspaceState } from "../../src/orchestration/workspace-state/workspace-state.js";
import { testDirectories, projectFolders } from "../helpers/directories.js";
import { projectStateDir } from "../../src/infra/platform/files/project-state-directory.js";

const TMP = join(tmpdir(), `flywheel-workspace-state-concurrency-${randomUUID()}`);

function unownedWorkspace(): string {
  const prepared = prepareWorkspaceState(testDirectories(TMP));
  prepared.generation.release();
  return prepared.dbFile;
}

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("joining a project's state generation", () => {
  it("joins the current generation as a participant that owns nothing of its own", () => {
    unownedWorkspace();

    expect(openWorkspaceState(projectFolders(TMP))).toBe(resolveEventStoreDbFile(projectStateDir(TMP)));

    expect(readdirSync(join(TMP, ".flywheel")).filter((name) => name.startsWith("project-generation.lock"))).toEqual([]);
  });

  it("refuses to join a generation that is not the current epoch", () => {
    const db = new Database(unownedWorkspace());
    try {
      db.exec("pragma user_version = 1");
    } finally {
      db.close();
    }

    expect(() => openWorkspaceState(projectFolders(TMP))).toThrow("an earlier release wrote this workspace state (epoch 1)");
  });
});
