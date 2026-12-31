/** What `flywheel update` tells an operator, and when it fails.
 *
 *  The command's whole user-visible surface is one line per outcome and an
 *  exit code. The wiring it does not own - the lease, the check, the policy,
 *  the installer - belongs to the coordinator and is proved there. */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { StartupDirectories } from "../../../../src/infra/platform/files/directory-authorities.js";
import type { LauncherContext } from "../../../../src/infra/process-supervisor.js";
import { refusingLauncher } from "../../../helpers/launcher-fake.js";
import { runUpdate, type UpdateRunResult } from "../../../../src/cli/commands/update.js";
import * as updateService from "../../../../src/orchestration/update/update-service.js";
import { projectFolders } from "../../../helpers/directories.js";

const originalLog = console.log;
const originalError = console.error;
let out: string[] = [];
let errors: string[] = [];

beforeEach(() => {
  out = [];
  errors = [];
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  process.exitCode = undefined;
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  process.exitCode = 0;
});

const directories: StartupDirectories = { userDataRoot: "/nowhere/.flywheel", accountHome: "/nowhere", ...projectFolders("/nowhere"), executionCwd: "/nowhere" };

const launcher: LauncherContext = {
  scope: refusingLauncher,
  guardian: {
    openGeneration: () => Promise.reject(new Error("a unit test never opens a guardian generation")),
    pid: () => Promise.reject(new Error("a unit test never starts a guardian")),
  },
  startGuardian: () => Promise.reject(new Error("a unit test never starts a guardian")),
};

describe("the update command's arguments", () => {
  test("explains the durable update control in --help", async () => {
    await runUpdate(["--help"], directories, launcher);

    expect(out.join("\n")).toContain("Usage: flywheel update");
    expect(process.exitCode ?? 0).toBe(0);
    expect(out.join("\n")).toContain("does not bypass the durable update control");
    expect(out.join("\n")).toContain("while automatic updates are off");
    expect(out.join("\n")).not.toMatch(/restart/i);
  });

  test("refuses an argument it does not take, and says what it takes", async () => {
    await runUpdate(["--force"], directories, launcher);

    expect(errors.join("\n")).toContain("Unknown update argument: --force");
    expect(errors.join("\n")).toContain("Usage: flywheel update");
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

/** The line `flywheel update` prints for a run of the coordinator that
 *  answers `result`, and whether the command failed. The coordinator is the
 *  one the command builds; only its run's answer is given. */
async function updateReport(result: UpdateRunResult, currentVersion: string): Promise<{ readonly message: string; readonly failed: boolean }> {
  const build = updateService.createUpdateService;
  const service = spyOn(updateService, "createUpdateService").mockImplementation((deps) => ({ ...build(deps), run: async () => result }));
  const version = process.env.FLYWHEEL_APP_VERSION;
  process.env.FLYWHEEL_APP_VERSION = currentVersion;
  try {
    await runUpdate([], directories, launcher);
    expect(process.exitCode ?? 0).toBe(errors.length === 0 ? 0 : 1);
  } finally {
    service.mockRestore();
    if (version === undefined) delete process.env.FLYWHEEL_APP_VERSION;
    else process.env.FLYWHEEL_APP_VERSION = version;
  }
  return { message: [...out, ...errors].join("\n"), failed: process.exitCode === 1 };
}

describe("what one run reports", () => {
  test("an installed release names the version and asks for no restart", async () => {
    expect(await updateReport({ kind: "installed", version: "1.5.0" }, "1.4.0")).toEqual({
      message: "Flywheel 1.5.0 is installed. A running Flywheel moves to it on its own.",
      failed: false,
    });
  });

  test("a build that is already newest names the version it is running", async () => {
    expect(await updateReport({ kind: "current" }, "1.4.0")).toEqual({ message: "Flywheel 1.4.0 is the newest release.", failed: false });
  });

  test("an available release that was not installed says so without claiming an install", async () => {
    expect(await updateReport({ kind: "available", version: "1.5.0" }, "1.4.0")).toEqual({
      message: "Flywheel 1.5.0 is available, and was not installed.",
      failed: false,
    });
  });

  test("a disabled policy is reported as guidance, not as a failure", async () => {
    const report = await updateReport({ kind: "policy-blocked", version: "1.5.0" }, "1.4.0");

    expect(report.failed).toBe(false);
    expect(report.message).toContain("Flywheel 1.5.0 is available");
    expect(report.message).toContain("Automatic updates are off");
    expect(report.message).toContain("nothing was downloaded");
  });

  test("a release a rollback refused is reported as the reason nothing was installed, not as a failure", async () => {
    const report = await updateReport({ kind: "refused", version: "1.5.0" }, "1.4.0");

    expect(report).toEqual({
      message: "Flywheel 1.5.0 is available, but it was rolled back on this account because it could not start its account service or could not open any project here, so it is not installed again. A newer release installs normally.",
      failed: false,
    });
  });

  test("another claimant of the account is an ordinary outcome", async () => {
    expect(await updateReport({ kind: "busy" }, "1.4.0")).toEqual({
      message: "Another Flywheel process is updating this account. Try again shortly.",
      failed: false,
    });
  });

  test("a failed run carries the reason and fails the command", async () => {
    expect(await updateReport({ kind: "failed", reason: "the release metadata request answered 503" }, "1.4.0")).toEqual({
      message: "The update could not be completed: the release metadata request answered 503",
      failed: true,
    });
  });
});
