/**
 * The live-build registry, exercised the way a launch and a collector use it.
 *
 * Liveness is a pid probe, so a dead process is represented by a pid the
 * operating system cannot have issued rather than by killing anything: these
 * tests spawn nothing.
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { liveBuildsDir, versionsDir } from "../../../../src/infra/platform/files/paths.js";
import { liveBuildIds, ownBuildId, registerLiveBuild } from "../../../../src/infra/update/live-builds.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-live-builds-"));

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** Higher than any pid an operating system issues, so nothing runs under it. */
const UNISSUED_PID = 2_147_483_646;

const BUILD_A = "a".repeat(64);
const BUILD_B = "b".repeat(64);
const ASSET = "flywheel-darwin-arm64.tar.gz";

let accounts = 0;

/** An account root holding one installed build, and the path of the executable
 *  a process launched from it would run. */
function accountWithBuild(overrides: { buildId?: string; notes?: string } = {}) {
  accounts += 1;
  const userDataRoot = path.join(TMP, `account-${accounts}`);
  const version = "1.4.0";
  const buildId = BUILD_A;
  const buildDir = path.join(versionsDir(userDataRoot), version, buildId);
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, "build.json"), JSON.stringify({ version, buildId, asset: ASSET, ...overrides }));
  fs.writeFileSync(path.join(buildDir, "flywheel-bin"), "#!/bin/sh\n", { mode: 0o755 });
  return { userDataRoot, buildId, execPath: path.join(buildDir, "flywheel-bin") };
}

describe("identifying the running build", () => {
  test("an installed executable of another account is not this account's build", () => {
    const account = accountWithBuild();
    const other = accountWithBuild();
    expect(ownBuildId(account.userDataRoot, other.execPath)).toBeUndefined();
  });

  test("a tree that states another build than its own place is not the build it sits in", () => {
    // The one case that makes an identity claim worth checking: the directory
    // name says one build, the metadata inside says another.
    const account = accountWithBuild({ buildId: BUILD_B });

    expect(ownBuildId(account.userDataRoot, account.execPath)).toBeUndefined();
  });

  test("a build directory that describes nothing is not identified", () => {
    const account = accountWithBuild();
    fs.rmSync(path.join(path.dirname(account.execPath), "build.json"));

    expect(ownBuildId(account.userDataRoot, account.execPath)).toBeUndefined();
  });
});

describe("declaring and withdrawing", () => {
  test("an installed build with over 64 KiB of metadata declares itself and withdraws", () => {
    const account = accountWithBuild({ notes: "x".repeat(64 * 1024) });
    expect(ownBuildId(account.userDataRoot, account.execPath)).toBe(BUILD_A);

    const withdraw = registerLiveBuild(account.userDataRoot, account.execPath);

    expect(fs.readdirSync(liveBuildsDir(account.userDataRoot)).sort()).toEqual([`${account.buildId}.${process.pid}`]);
    expect(liveBuildIds(account.userDataRoot)).toEqual(new Set([account.buildId]));

    withdraw();
    expect(fs.readdirSync(liveBuildsDir(account.userDataRoot)).sort()).toEqual([]);
    expect(liveBuildIds(account.userDataRoot)).toEqual(new Set());
    // Withdrawing twice is withdrawing: an absent entry is already gone.
    expect(() => withdraw()).not.toThrow();
  });

  test("a run from a source checkout declares nothing and writes no registry", () => {
    const account = accountWithBuild();

    const withdraw = registerLiveBuild(account.userDataRoot, process.execPath);
    expect(liveBuildIds(account.userDataRoot)).toEqual(new Set());
    expect(fs.existsSync(liveBuildsDir(account.userDataRoot))).toBe(false);
    withdraw();
  });
});

describe("reading the registry", () => {
  test("a scan reports live builds, removes dead registrations and leaves foreign entries alone", () => {
    const account = accountWithBuild();
    fs.mkdirSync(liveBuildsDir(account.userDataRoot), { recursive: true });
    fs.writeFileSync(path.join(liveBuildsDir(account.userDataRoot), `${BUILD_A}.${UNISSUED_PID}`), "");
    fs.writeFileSync(path.join(liveBuildsDir(account.userDataRoot), `${BUILD_B}.${process.pid}`), "");

    for (const name of ["notes.txt", `${BUILD_A}.0`, `${BUILD_A}.${process.pid}.extra`, "short.1"]) {
      fs.writeFileSync(path.join(liveBuildsDir(account.userDataRoot), name), "");
    }

    expect(liveBuildIds(account.userDataRoot)).toEqual(new Set([BUILD_B]));
    expect(fs.readdirSync(liveBuildsDir(account.userDataRoot)).sort()).toEqual([`${BUILD_A}.0`, `${BUILD_A}.${process.pid}.extra`, `${BUILD_B}.${process.pid}`, "notes.txt", "short.1"]);
  });
});
