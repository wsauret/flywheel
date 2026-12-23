/** Two processes over one project's state generation.
 *
 *  A generation is the workspace members of one epoch: the event store, its
 *  sidecars, its rebuildable indexes and their sidecars, and the session and
 *  breadcrumb trees. The owners here are real processes, because what one owner
 *  may do to rows that another holds open is a cross-process rule. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { ProjectDirectories } from "../../src/infra/platform/files/directory-authorities.js";
import { resolveEventStoreDbFile } from "../../src/infra/platform/files/paths.js";
import { openWorkspaceState, prepareWorkspaceState } from "../../src/orchestration/workspace-state/workspace-state.js";
import { LOAD_SHIPPED_CATALOG } from "../helpers/child-module-catalog.js";
import { testDirectories } from "../helpers/directories.js";

const REPO = join(import.meta.dir, "..", "..");
const TMP = join(tmpdir(), `flywheel-workspace-state-concurrency-${randomUUID()}`);

/** Owns the generation the way a normal Flywheel start does, reports that it
 *  holds it, and keeps holding it until it is told to stop. */
const HOLDER = `
${LOAD_SHIPPED_CATALOG}
import { existsSync } from "node:fs";
import { prepareWorkspaceState } from ${JSON.stringify(pathToFileURL(join(REPO, "src/orchestration/workspace-state/workspace-state.js")).href)};

const prepared = prepareWorkspaceState(JSON.parse(process.argv[2]));
await Bun.write(process.argv[3], "");
while (!existsSync(process.argv[4])) await Bun.sleep(2);
prepared.generation.release();
`;

function directories(): ProjectDirectories {
  return testDirectories(TMP);
}

/** A current workspace nobody owns any more: prepared once, then released, so
 *  the only owners the next start can observe are the ones a test adds. */
function unownedWorkspace(): string {
  const prepared = prepareWorkspaceState(directories());
  prepared.generation.release();
  return prepared.dbFile;
}

function writeWorker(name: string, source: string): string {
  const script = join(TMP, name);
  writeFileSync(script, source);
  return script;
}

/** A live process that owns the generation, and the handle that stops it. */
async function startHolder(): Promise<{ stop: () => Promise<void> }> {
  const ready = join(TMP, "holder-ready");
  const stopFile = join(TMP, "holder-stop");
  const child = Bun.spawn(["bun", writeWorker("holder.ts", HOLDER), JSON.stringify(directories()), ready, stopFile], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  while (!existsSync(ready)) {
    if (child.exitCode !== null) throw new Error(`holder exited early: ${await new Response(child.stderr).text()}`);
    await Bun.sleep(2);
  }
  return {
    stop: async () => {
      writeFileSync(stopFile, "");
      expect(await child.exited).toBe(0);
    },
  };
}

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("one project's state generation across processes", () => {
  it("drops obsolete prune evidence only after other owners exit", async () => {
    const holder = await startHolder();
    const dbFile = resolveEventStoreDbFile(TMP);
    const evidenceTableExists = (): boolean => {
      const db = new Database(dbFile, { readonly: true });
      try {
        return db.query("select 1 from sqlite_master where type = 'table' and name = 'event_prune'").get() !== null;
      } finally {
        db.close();
      }
    };
    try {
      const db = new Database(dbFile);
      try {
        db.exec("create table event_prune (aggregate_id text not null, seq integer not null, type text not null, origin text not null)");
        db.exec("insert into event_prune values ('workflow:w1', 1, 'queue.state.changed', 'runtime')");
        // The release that wrote this table predates the settled row, so its
        // store has none and its first open runs every stored-fact pass.
        db.exec("delete from event where type = 'workspace.facts.settled'");
      } finally {
        db.close();
      }
      const joined = prepareWorkspaceState(directories());
      joined.generation.release();
      expect(evidenceTableExists()).toBe(true);
    } finally {
      await holder.stop();
    }

    const prepared = prepareWorkspaceState(directories());
    try {
      expect(evidenceTableExists()).toBe(false);
    } finally {
      prepared.generation.release();
    }
  }, 30_000);

  it("joins the current generation as a participant that owns nothing of its own", () => {
    unownedWorkspace();

    expect(openWorkspaceState(TMP)).toBe(resolveEventStoreDbFile(TMP));

    expect(readdirSync(join(TMP, ".flywheel")).filter((name) => name.startsWith("project-generation.lock"))).toEqual([]);
  });

  it("refuses to join a generation that is not the current epoch", () => {
    const db = new Database(unownedWorkspace());
    try {
      db.exec("pragma user_version = 1");
    } finally {
      db.close();
    }

    expect(() => openWorkspaceState(TMP)).toThrow("an earlier release wrote this workspace state (epoch 1)");
  });
});
