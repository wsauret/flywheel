/** The session tree is Flywheel-owned state inside a project directory the user
 *  and every tool can write. A component of it that another writer replaced must
 *  never carry an owner-lock write, a lock read, or a recursive deletion out of
 *  the project, and a session id that is not one path component must not name a
 *  directory at all. */

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { breadcrumbPassOf } from "../../../helpers/breadcrumb-pass.js";
import { CONTAINMENT_REFUSAL } from "../../../helpers/containment-refusal.js";
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DebugLog } from "../../../../src/infra/diagnostics/debug-log";
import { SLOW_UNIT_BUDGET_MS } from "../../../../src/infra/diagnostics/event-loop-lag";
import { Log } from "../../../../src/infra/diagnostics/log";
import { ensureSessionDir, resolveOwnerPidPath, resolveSavedWorkFile, resolveSessionDir } from "../../../../src/infra/platform/files/paths";
import {
  createBreadcrumbMaintenance,
  deleteSessionArtifacts,
  sweepBreadcrumbs,
  sweepIdleScratch,
  writeArtifactBreadcrumb,
} from "../../../../src/orchestration/session/persistence/storage/session-artifacts";
import { isSessionOwnerGone, removeOwnerPid, writeOwnerPid } from "../../../../src/orchestration/session/pid-lock";
import { mutationGitDirectoryName, mutationGitRuntimeExists } from "../../../../src/orchestration/agent-runtime/tools/bash/git/bash-git-wrapper";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

const mutationGit = { current: mutationGitDirectoryName(process.execPath, process.platform), runtimeExists: mutationGitRuntimeExists };

const sessionId = "session-tree-safety";
let baseDir: string;
let outside: string;

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-session-tree-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-session-outside-"));
});

afterEach(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("a session id is one path component", () => {
  it.each([["empty", ""], ["dot", "."], ["parent", ".."], ["separator", "a/b"], ["backslash", "..\\b"], ["nul", "with\0nul"]])(
    "refuses a %s session id everywhere a session names a directory",
    (_label, rejected) => {
      expect(() => resolveSessionDir(rejected, projectStateDir(baseDir))).toThrow("one path component");
      expect(() => resolveOwnerPidPath(rejected, projectStateDir(baseDir))).toThrow("one path component");
      expect(() => ensureSessionDir(rejected, projectStateDir(baseDir))).toThrow("one path component");
      expect(() => writeOwnerPid(rejected, projectStateDir(baseDir))).toThrow("one path component");
      expect(() => deleteSessionArtifacts(rejected, projectStateDir(baseDir))).toThrow("one path component");
    },
  );
});

describe("the owner lock refuses a replaced session component", () => {
  it("refuses a session directory that is a symlink and writes no lock inside it", () => {
    fs.mkdirSync(path.join(baseDir, ".flywheel", "sessions"), { recursive: true });
    fs.symlinkSync(outside, resolveSessionDir(sessionId, projectStateDir(baseDir)));

    expect(() => writeOwnerPid(sessionId, projectStateDir(baseDir))).toThrow(CONTAINMENT_REFUSAL);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("refuses a sessions directory that is a symlink", () => {
    fs.mkdirSync(path.join(baseDir, ".flywheel"), { recursive: true });
    fs.symlinkSync(outside, path.join(baseDir, ".flywheel", "sessions"));

    expect(() => writeOwnerPid(sessionId, projectStateDir(baseDir))).toThrow(CONTAINMENT_REFUSAL);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("reads no owner through a lock that is a symlink, and removing it unlinks the link only", () => {
    ensureSessionDir(sessionId, projectStateDir(baseDir));
    const target = path.join(outside, "owner.pid");
    // A pid no process holds: read through the link, it would prove the owner gone.
    fs.writeFileSync(target, String(2 ** 30));
    fs.symlinkSync(target, resolveOwnerPidPath(sessionId, projectStateDir(baseDir)));

    // The link is not a record, so the owner stays a question left open.
    expect(isSessionOwnerGone(sessionId, projectStateDir(baseDir))).toBe(false);
    removeOwnerPid(sessionId, projectStateDir(baseDir));
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readdirSync(resolveSessionDir(sessionId, projectStateDir(baseDir)))).toEqual([]);
  });
});

describe("deleting one session's artifacts", () => {
  it("unlinks a symlink inside the session instead of deleting what it points at", () => {
    ensureSessionDir(sessionId, projectStateDir(baseDir));
    fs.writeFileSync(path.join(outside, "evidence.txt"), "not ours");
    fs.symlinkSync(outside, path.join(resolveSessionDir(sessionId, projectStateDir(baseDir)), "scratch"));

    deleteSessionArtifacts(sessionId, projectStateDir(baseDir));

    expect(fs.existsSync(resolveSessionDir(sessionId, projectStateDir(baseDir)))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "evidence.txt"), "utf8")).toBe("not ours");
  });

  it("deletes nothing outside the project when the session directory is a symlink", () => {
    fs.mkdirSync(path.join(baseDir, ".flywheel", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(outside, "evidence.txt"), "not ours");
    fs.symlinkSync(outside, resolveSessionDir(sessionId, projectStateDir(baseDir)));

    deleteSessionArtifacts(sessionId, projectStateDir(baseDir));

    expect(fs.existsSync(resolveSessionDir(sessionId, projectStateDir(baseDir)))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "evidence.txt"), "utf8")).toBe("not ours");
  });
});

describe("a project root another writer replaced", () => {
  /** The project root is the base every session artifact operation walks from,
   *  and Flywheel owns that component: a link at it would carry a breadcrumb
   *  write, an inventory, a sweep, or a deletion into a tree the project does not
   *  own. */
  function linkedRoot(): string {
    const link = path.join(baseDir, "linked-root");
    fs.symlinkSync(outside, link);
    return link;
  }

  it("refuses every session artifact operation, and writes nothing through the link", async () => {
    fs.mkdirSync(path.join(outside, ".flywheel", "sessions", sessionId), { recursive: true });
    fs.writeFileSync(path.join(outside, ".flywheel", "sessions", sessionId, "evidence.txt"), "not ours");
    const expiredBreadcrumb = path.join(outside, ".flywheel", "agent-outputs", sessionId, "search_2026-01-01T00-00-00-000Z_abc123.txt");
    fs.mkdirSync(path.dirname(expiredBreadcrumb), { recursive: true });
    fs.writeFileSync(expiredBreadcrumb, "not ours");
    fs.utimesSync(expiredBreadcrumb, 0, 0);
    const root = linkedRoot();

    expect(() => writeArtifactBreadcrumb({ stateDir: projectStateDir(root), artifactScopeId: sessionId, toolName: "bash", content: "payload" })).toThrow();
    await expect(sweepIdleScratch({ stateDir: projectStateDir(root), now: Date.now(), signal: new AbortController().signal, runGit: async () => { throw new Error("the sweep reached git"); }, mutationGit }))
      .rejects.toThrow(CONTAINMENT_REFUSAL);
    // The breadcrumb sweep runs as maintenance, which records its refusal.
    createBreadcrumbMaintenance(projectStateDir(root)).request();
    await Promise.resolve();
    expect(() => deleteSessionArtifacts(sessionId, projectStateDir(root))).toThrow(CONTAINMENT_REFUSAL);

    expect(fs.readFileSync(path.join(outside, ".flywheel", "sessions", sessionId, "evidence.txt"), "utf8")).toBe("not ours");
    expect(fs.readdirSync(path.dirname(expiredBreadcrumb))).toEqual([path.basename(expiredBreadcrumb)]);
    expect(fs.readFileSync(expiredBreadcrumb, "utf8")).toBe("not ours");
    expect(fs.readdirSync(path.join(outside, ".flywheel")).sort()).toEqual(["agent-outputs", "sessions"]);
  });
});

describe("one session's breadcrumb tree", () => {
  const breadcrumbDir = (id: string): string => path.join(baseDir, ".flywheel", "agent-outputs", id);

  it("writes owner-only breadcrumbs and deletes each session tree idempotently without following links", () => {
    ensureSessionDir(sessionId, projectStateDir(baseDir));
    fs.mkdirSync(path.join(resolveSessionDir(sessionId, projectStateDir(baseDir)), "scratch"), { recursive: true });
    fs.writeFileSync(path.join(resolveSessionDir(sessionId, projectStateDir(baseDir)), "scratch", "run.sh"), "#!/bin/sh\n");
    const saved = resolveSavedWorkFile(projectStateDir(baseDir), sessionId, "script");
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, "state");
    const written = writeArtifactBreadcrumb({ stateDir: projectStateDir(baseDir), artifactScopeId: sessionId, toolName: "bash", content: "payload" });

    expect(fs.readFileSync(written, "utf8")).toBe("payload");
    if (POSIX_FILE_MODES) expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    expect(path.dirname(written)).toBe(breadcrumbDir(sessionId));
    expect(() => writeArtifactBreadcrumb({ stateDir: projectStateDir(baseDir), artifactScopeId: "a/b", toolName: "bash", content: "x" }))
      .toThrow("one path component");

    fs.writeFileSync(path.join(outside, "evidence.txt"), "not ours");
    fs.symlinkSync(outside, path.join(breadcrumbDir(sessionId), "linked"));

    deleteSessionArtifacts(sessionId, projectStateDir(baseDir));

    expect(fs.existsSync(written)).toBe(false);
    expect(fs.existsSync(saved)).toBe(false);
    expect(fs.existsSync(breadcrumbDir(sessionId))).toBe(false);
    expect(fs.existsSync(resolveSessionDir(sessionId, projectStateDir(baseDir)))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "evidence.txt"), "utf8")).toBe("not ours");
    deleteSessionArtifacts(sessionId, projectStateDir(baseDir));
  });
});

describe("the project-wide breadcrumb sweep", () => {
  const NOW = Date.parse("2026-08-06T12:00:00.000Z");
  const DAY_MS = 24 * 60 * 60 * 1000;

  function plant(id: string, modifiedAt: number, namedAt = modifiedAt): string {
    const dir = path.join(baseDir, ".flywheel", "agent-outputs", id);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `search_${new Date(namedAt).toISOString().replace(/[:.]/g, "-")}_abc123.txt`);
    fs.writeFileSync(filePath, "full output");
    fs.utimesSync(filePath, modifiedAt / 1_000, modifiedAt / 1_000);
    return filePath;
  }

  /** One maintenance pass with the clock at `now`, as a finished tool call
   *  requests it. */
  async function sweepAt(now: number): Promise<void> {
    setSystemTime(now);
    await breadcrumbPassOf(() => createBreadcrumbMaintenance(projectStateDir(baseDir)).request());
  }

  /** Lets a request reach its host and the host's answer reach the owner. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  }

  afterEach(() => {
    setSystemTime();
  });

  it("expires only minted names past the inclusive modification-time boundary across sessions", async () => {
    const boundary = plant("session-fresh", NOW - 7 * DAY_MS, NOW - 30 * DAY_MS);
    const expired = plant("session-aged", NOW - 8 * DAY_MS, NOW);
    ensureSessionDir("session-aged", projectStateDir(baseDir));
    const foreignDir = path.join(baseDir, ".flywheel", "agent-outputs", "session-foreign");
    fs.mkdirSync(foreignDir, { recursive: true });
    const foreign = path.join(foreignDir, "notes.txt");
    fs.writeFileSync(foreign, "someone else's file");
    fs.utimesSync(foreign, 0, 0);

    await sweepAt(NOW);

    expect(fs.readFileSync(foreign, "utf8")).toBe("someone else's file");
    expect(fs.existsSync(boundary)).toBe(true);
    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(path.dirname(expired))).toBe(false);
    expect(fs.existsSync(resolveSessionDir("session-aged", projectStateDir(baseDir)))).toBe(true);
  });

  it("isolates an unsafe entry and still removes expired safe breadcrumbs", async () => {
    const unsafeDir = path.join(baseDir, ".flywheel", "agent-outputs", "a-unsafe");
    fs.mkdirSync(unsafeDir, { recursive: true });
    fs.writeFileSync(path.join(outside, "evidence.txt"), "not ours");
    fs.symlinkSync(outside, path.join(unsafeDir, "search_2026-01-01T00-00-00-000Z_abc123.txt"));
    const expired = plant("z-safe", NOW - 8 * DAY_MS);

    await sweepAt(NOW);

    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.readFileSync(path.join(outside, "evidence.txt"), "utf8")).toBe("not ours");
  });

  it("runs one pass per project per cadence window", async () => {
    const first = plant("session-a", Date.now() - 8 * DAY_MS);
    const maintenance = createBreadcrumbMaintenance(projectStateDir(baseDir));
    await breadcrumbPassOf(() => {
      maintenance.request();
      maintenance.request();
    });
    expect(fs.existsSync(first)).toBe(false);

    // Inside the window the coordinator declines: the next completion pays for
    // the next pass, not this one.
    const second = plant("session-b", Date.now() - 8 * DAY_MS);
    maintenance.request();
    await settle();
    expect(fs.existsSync(second)).toBe(true);
  });

  it("asks its host for each pass and removes nothing on the thread that requested it", async () => {
    setSystemTime(NOW);
    const expired = plant("session-aged", NOW - 8 * DAY_MS);
    const fresh = plant("session-fresh", NOW - DAY_MS);
    const passes: PromiseWithResolvers<void>[] = [];
    const maintenance = createBreadcrumbMaintenance(projectStateDir(baseDir), () => {
      const pass = Promise.withResolvers<void>();
      passes.push(pass);
      return pass.promise;
    });

    maintenance.request();
    maintenance.request();
    await settle();
    expect(passes).toHaveLength(1);
    expect(fs.existsSync(expired)).toBe(true);

    // The host's pass is the same sweep on whatever thread runs it, and it records itself once.
    using record = spyOn(DebugLog, "record");
    const swept = await sweepBreadcrumbs(projectStateDir(baseDir), NOW);
    passes[0]!.resolve();

    expect(swept).toEqual({ trees: 2, removedTrees: 1, removedFiles: 1, keptEntries: 1, failures: 0, durationMs: expect.any(Number) });
    expect(fs.existsSync(path.dirname(expired))).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(record.mock.calls).toEqual([[{ type: "session.breadcrumbs.swept", payload: swept }]]);
  });

  it("gives waiting work a turn between trees, and leaves the same entries as an unbroken pass", async () => {
    const expired = ["session-a", "session-c", "session-e"].map((id) => plant(id, NOW - 8 * DAY_MS));
    const fresh = ["session-b", "session-d"].map((id) => plant(id, NOW - DAY_MS));
    const expiredLeft = (): number => expired.filter((file) => fs.existsSync(file)).length;
    using record = spyOn(DebugLog, "record");
    // Every clock read spends one slice, so each tree is a slice of its own.
    let clock = 0;
    let leftAtOtherWork: number | undefined;
    setImmediate(() => { leftAtOtherWork = expiredLeft(); });

    const swept = await sweepBreadcrumbs(projectStateDir(baseDir), NOW, { scheduling: { now: () => (clock += SLOW_UNIT_BUDGET_MS) } });

    expect(leftAtOtherWork).toBeGreaterThan(0);
    expect(expiredLeft()).toBe(0);
    expect(fs.readdirSync(path.join(baseDir, ".flywheel", "agent-outputs")).sort()).toEqual(["session-b", "session-d"]);
    expect(fresh.every((file) => fs.existsSync(file))).toBe(true);
    expect(swept).toEqual({ trees: 5, removedTrees: 3, removedFiles: 3, keptEntries: 2, failures: 0, durationMs: expect.any(Number) });
    expect(record.mock.calls).toEqual([[{ type: "session.breadcrumbs.swept", payload: swept }]]);
  });

  it("stops at its next turn once its signal aborts, and records what it did", async () => {
    const first = plant("session-a", NOW - 8 * DAY_MS);
    const second = plant("session-b", NOW - 8 * DAY_MS);
    using record = spyOn(DebugLog, "record");
    const shutdown = new AbortController();
    let clock = 0;

    const swept = await sweepBreadcrumbs(projectStateDir(baseDir), NOW, {
      signal: shutdown.signal,
      scheduling: {
        now: () => (clock += SLOW_UNIT_BUDGET_MS),
        yieldToNextTask: async () => { if (!fs.existsSync(first)) shutdown.abort(); },
      },
    });

    expect(swept).toEqual({ trees: 1, removedTrees: 1, removedFiles: 1, keptEntries: 0, failures: 0, durationMs: expect.any(Number) });
    expect(fs.existsSync(second)).toBe(true);
    expect(record.mock.calls).toEqual([[{ type: "session.breadcrumbs.swept", payload: swept }]]);
  });

  it("asks for no pass once it is stopped", async () => {
    let asked = 0;
    const maintenance = createBreadcrumbMaintenance(projectStateDir(baseDir), async () => { asked += 1; });

    maintenance.stop();
    maintenance.request();
    await settle();

    expect(asked).toBe(0);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("the Worker ended"))],
    ["throws", () => { throw new Error("the Worker ended"); }],
  ])("warns once for a pass whose host %s, and asks again in the next cadence window", async (_how, fail) => {
    setSystemTime(NOW);
    using warn = spyOn(Log.create({ service: "session-artifacts" }), "warn").mockImplementation(() => {});
    let asked = 0;
    const maintenance = createBreadcrumbMaintenance(projectStateDir(baseDir), () => {
      asked += 1;
      return fail();
    });

    maintenance.request();
    await settle();
    maintenance.request();
    await settle();
    expect(asked).toBe(1);
    expect(warn.mock.calls).toEqual([["breadcrumb sweep failed", { error: "the Worker ended" }]]);

    setSystemTime(NOW + 60 * 60 * 1000);
    maintenance.request();
    await settle();
    expect(asked).toBe(2);
  });
});