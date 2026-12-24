import { describe, expect, test } from "bun:test";

import { join, resolve } from "node:path";
import { runPackageSmoke, tarExecutable, verifyPackagedTokenizer, verifyStringEditPlanner, type PackageSmokeDependencies } from "../../../scripts/readiness-package-smoke.js";
import { planStringEdits } from "../../../src/infra/substrate/file-mutations/file-edit/string-edit.js";

const SMOKE = resolve("/scratch/smoke");
const workspace = {
  root: SMOKE,
  extracted: join(SMOKE, "extracted"),
  home: join(SMOKE, "home"),
  bin: join(SMOKE, "bin"),
  project: join(SMOKE, "project"),
};

function dependencies(results: readonly { exitCode: number; stdout: string; stderr: string }[], calls: string[] = []): PackageSmokeDependencies {
  let index = 0;
  return {
    createWorkspace: () => workspace,
    probeRipgrepAddon: async (path) => { calls.push(`ripgrep:${path}`); return 1; },
    probeTokenizerAsset: async (path) => { calls.push(`tokenizer:${path}`); return "O200kBase,ClaudeV3,ClaudeV47,ClaudeV5,ClaudeV5Sonnet"; },
    probeStringEditPlanner: async () => { calls.push("planners"); return "exact,line-ending,uniform-indent"; },
    run: (command) => { calls.push(command.join(" ")); return results[index++] ?? { exitCode: 0, stdout: "", stderr: "" }; },
    readText: (path) => {
      calls.push(`read:${path}`);
      return JSON.stringify({ version: "0.0.8", buildId: BUILD_ID, asset: "flywheel-linux-x64.tar.gz" });
    },
    cleanup: () => undefined,
    findPowerShell: () => "powershell",
    environment: {},
    loginHome: () => "/root",
  };
}

const success = { exitCode: 0, stdout: "", stderr: "" };
const AGY = { exitCode: 0, stdout: "1.5.14\n", stderr: "" };
const ARCHIVE = { target: "linux-x64", archive: "/archive.tar.gz", expectedVersion: "0.0.8", expectedAntigravityVersion: "1.5.14" };
const BUILD_ID = "d".repeat(64);

describe("readiness package smoke", () => {
  test("propagates a packaged version mismatch", async () => {
    const deps = dependencies([success, AGY, success, { exitCode: 0, stdout: "flywheel 9.9.9", stderr: "" }]);
    await expect(runPackageSmoke(ARCHIVE, deps)).rejects.toThrow('installed version was "flywheel 9.9.9"');
  });

  test("requires the installed build to name the build identity its archive states", async () => {
    const deps = dependencies([success, AGY, success, { exitCode: 0, stdout: "flywheel 0.0.8", stderr: "" }]);
    await expect(runPackageSmoke(ARCHIVE, deps)).rejects.toThrow(`not "flywheel 0.0.8 (build ${BUILD_ID})"`);
  });

  test("propagates a failed required subprocess", async () => {
    const deps = dependencies([{ exitCode: 2, stdout: "", stderr: "corrupt archive" }]);
    await expect(runPackageSmoke(ARCHIVE, deps)).rejects.toThrow("archive extraction exited 2: corrupt archive");
  });

  test("refuses an archive whose Antigravity CLI reports another version than the pin", async () => {
    const deps = dependencies([success, { exitCode: 0, stdout: "1.5.13\n", stderr: "" }]);
    await expect(runPackageSmoke(ARCHIVE, deps)).rejects.toThrow('the packaged Antigravity CLI reported "1.5.13\\n", not the pinned 1.5.14');
    const prerelease = dependencies([success, { exitCode: 0, stdout: "1.5.14-rc.1\n", stderr: "" }]);
    await expect(runPackageSmoke(ARCHIVE, prerelease)).rejects.toThrow('the packaged Antigravity CLI reported "1.5.14-rc.1\\n", not the pinned 1.5.14');
  });

  test("defines exact, CRLF, and tab-indentation planner probes that the TypeScript planner passes", () => {
    const calls: Array<{ source: string; oldString: string; newString: string }> = [];
    const summary = verifyStringEditPlanner((source, edits) => {
      for (const edit of edits) calls.push({ source, oldString: edit.oldString, newString: edit.newString });
      return planStringEdits(source, edits);
    });

    expect(calls).toEqual([
      { source: "one two", oldString: "two", newString: "three" },
      { source: "one\r\ntwo\r\n", oldString: "one\ntwo\n", newString: "uno\ndos\n" },
      { source: "fn main() {\n\tone\n\ttwo\n}\n", oldString: "one\ntwo", newString: "uno\ndos" },
    ]);
    expect(summary).toBe("exact,line-ending,uniform-indent");
    expect(() => verifyStringEditPlanner(() => ({ content: "wrong", matchKinds: ["exact"] }))).toThrow("string edit planner failed exact probe");
  });

  test("runs the planner probe on its own", async () => {
    const calls: string[] = [];
    await runPackageSmoke({ target: "darwin-arm64", planners: true }, dependencies([], calls));
    expect(calls).toEqual(["planners"]);
  });

  test("probes a staged ripgrep addon", async () => {
    const calls: string[] = [];
    const addon = resolve("/dist/native/flywheel-ripgrep.win32-x64.node");
    await runPackageSmoke({ target: "win32-x64", addon }, dependencies([], calls));
    expect(calls).toEqual([`ripgrep:${addon}`]);
  });

  test("probes the packaged ripgrep addon and the installed commands from an archive", async () => {
    const calls: string[] = [];
    const deps = dependencies([
      success,
      AGY,
      success,
      { exitCode: 0, stdout: `flywheel 0.0.8 (build ${BUILD_ID})`, stderr: "" },
      success,
      { exitCode: 1, stdout: "", stderr: join(workspace.project, ".flywheel", "flywheel.sqlite") },
    ], calls);

    await runPackageSmoke(ARCHIVE, deps);

    expect(calls).toEqual([
      `${tarExecutable()} -xzf ${resolve("/archive.tar.gz")} -C ${workspace.extracted}`,
      `ripgrep:${join(workspace.extracted, "flywheel-linux-x64", "build", "native", "linux-x64", "flywheel-ripgrep.linux-x64.node")}`,
      `tokenizer:${join(workspace.extracted, "flywheel-linux-x64", "build", "native", "linux-x64", "flywheel-tokenizer.wasm.zst")}`,
      `${join(workspace.extracted, "flywheel-linux-x64", "build", "native", "linux-x64", "agy")} --version`,
      `sh ${join(workspace.extracted, "flywheel-linux-x64", "install.sh")}`,
      `read:${join(workspace.extracted, "flywheel-linux-x64", "build", "build.json")}`,
      `${join(workspace.bin, "flywheel")} --version`,
      `${join(workspace.bin, "flywheel")} auth status`,
      `${join(workspace.bin, "flywheel")} --project-root ${workspace.project} events search --list-types`,
    ]);
  });

  test("in a container, starts the account service of the login home after the install, and fails when it does not listen", async () => {
    const installed = [success, AGY, success, { exitCode: 0, stdout: `flywheel 0.0.8 (build ${BUILD_ID})`, stderr: "" }, success, { exitCode: 1, stdout: "", stderr: join(workspace.project, ".flywheel", "flywheel.sqlite") }];
    const calls: string[] = [];
    await runPackageSmoke({ ...ARCHIVE, loginHome: true }, dependencies([...installed, { exitCode: 0, stdout: '{"flywheel":"serve.listening"}', stderr: "" }], calls));
    expect(calls.slice(-2)).toEqual([`${join(workspace.bin, "flywheel")} serve ensure`, `${join(workspace.bin, "flywheel")} kill`]);

    await expect(runPackageSmoke({ ...ARCHIVE, loginHome: true }, dependencies([...installed, { exitCode: 1, stdout: "trusted probe program is unavailable: systemctl", stderr: "" }]))).rejects.toThrow("installed serve ensure exited 1");
  });

  test("verifies the tracked tokenizer digest, strict ABI, and fixtures without a target binary", async () => {
    const root = resolve(import.meta.dir, "../../..");
    await expect(verifyPackagedTokenizer(
      join(root, "crates", "tokenizer", "flywheel-tokenizer.wasm.zst"),
      join(root, "crates", "tokenizer", "tokenizer-prebuilt.json"),
    )).resolves.toBe("O200kBase,ClaudeV3,ClaudeV47,ClaudeV5,ClaudeV5Sonnet");
  });
});
