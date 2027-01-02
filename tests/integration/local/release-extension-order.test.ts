/** Runs the real `scripts/release.ts` in a scratch repository with a local origin. Git is real; `gh`, every `bun run`
 *  step, and the release listing are stand-ins that record their calls, so nothing leaves the machine. It shows when
 *  the release command asks for the Marketplace upload, which no test of a single function can show. */

import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_ASSETS, RELEASE_TARGETS } from "../../../scripts/release-contract.js";
import { fileTemporaryDirectory, temporaryDirectories } from "../../helpers/directories.js";

const REPOSITORY = join(import.meta.dir, "../../..");
const CHECK = "gh workflow run vscode-marketplace.yml --ref main --repo wsauret/flywheel";
const UPLOAD = "gh workflow run vscode-marketplace.yml --ref main -f tag=v0.0.1 --repo wsauret/flywheel";
const PUBLISH = "gh release edit v0.0.1 --repo wsauret/flywheel --draft=false --latest";

/** Each record is the command and the number of commits at that moment. Run 2 is the upload, and run 1 any other run. */
const RECORD = 'echo "$(basename "$0") $*|$(git rev-list --count HEAD)" >> "$RELEASE_LOG"';
const GH = `#!/bin/sh
${RECORD}
case "$*" in
  "workflow run"*tag=*) echo https://github.com/wsauret/flywheel/actions/runs/2 ;;
  "workflow run"*) echo https://github.com/wsauret/flywheel/actions/runs/1 ;;
  "run watch $FAILED_RUN "*) exit 1 ;;
  "release view"*isDraft*) echo false ;;
  "release view"*) echo "$RELEASE_ASSET_NAMES" ;;
esac
`;

const template = fileTemporaryDirectory("flywheel-release-template-");

describe.skipIf(process.platform === "win32")("the release command and the VS Code Marketplace", () => {
  const directory = temporaryDirectories();

  function git(cwd: string, ...args: string[]): void {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnvironment(), stdout: "pipe", stderr: "pipe", windowsHide: true });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }

  function gitEnvironment() {
    return { ...process.env, GIT_AUTHOR_NAME: "release", GIT_AUTHOR_EMAIL: "release@localhost", GIT_COMMITTER_NAME: "release", GIT_COMMITTER_EMAIL: "release@localhost" };
  }

  beforeAll(() => {
    const root = template;
    cpSync(join(REPOSITORY, "scripts"), join(root, "scripts"), { recursive: true });
    for (const name of ["src", "crates", "node_modules"]) symlinkSync(join(REPOSITORY, name), join(root, name));
    for (const name of ["package.json", "bun.lock", "install.sh", "install.ps1", ".claude-plugin"]) cpSync(join(REPOSITORY, name), join(root, name), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "/dist\n/node_modules\n");

    // The recorded steps build nothing, so what they would build is staged here.
    const dist = join(root, "dist");
    mkdirSync(dist);
    for (const name of [...RELEASE_ASSETS, "release-notes.md"]) writeFileSync(join(dist, name), name);
    for (const target of RELEASE_TARGETS) {
      const native = join(dist, `flywheel-${target}`, "build", "native", target);
      mkdirSync(native, { recursive: true });
      cpSync(join(REPOSITORY, "crates", "tokenizer", "flywheel-tokenizer.wasm.zst"), join(native, "flywheel-tokenizer.wasm.zst"));
      const tar = Bun.spawnSync(["tar", "-czf", `flywheel-${target}.tar.gz`, `flywheel-${target}`], { cwd: dist, stdout: "pipe", stderr: "pipe", windowsHide: true });
      if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
      rmSync(join(dist, `flywheel-${target}`), { recursive: true });
    }
  });

  function release(args: readonly string[], options: { readonly repository?: string; readonly failedRun?: string } = {}) {
    const scratch = directory("flywheel-release-order-");
    const root = join(scratch, "repository");
    cpSync(template, root, { recursive: true, verbatimSymlinks: true });
    git(scratch, "init", "--quiet", "--bare", "origin.git");
    git(root, "init", "--quiet", "--initial-branch", "release");
    git(root, "add", "--all");
    git(root, "commit", "--quiet", "--no-verify", "-m", "chore: start");
    git(root, "remote", "add", "origin", join(scratch, "origin.git"));

    const bin = join(scratch, "bin");
    mkdirSync(bin);
    for (const [name, text] of [["gh", GH], ["bun", `#!/bin/sh\n${RECORD}\n`]] as const) {
      writeFileSync(join(bin, name), text);
      chmodSync(join(bin, name), 0o755);
    }
    const noRelease = join(scratch, "no-release.ts");
    writeFileSync(noRelease, "globalThis.fetch = Object.assign(async () => new Response(null, { status: 404 }), { preconnect() {} });\n");

    const log = join(scratch, "calls.log");
    const result = Bun.spawnSync([process.execPath, "--preload", noRelease, "scripts/release.ts", ...args], {
      cwd: root,
      env: {
        ...gitEnvironment(),
        PATH: `${bin}:${process.env.PATH}`,
        PUBLIC_REPO: options.repository ?? "",
        FLYWHEEL_RELEASE_REPORT_ENDPOINT: "https://reports.example/reports",
        RELEASE_LOG: log,
        RELEASE_ASSET_NAMES: RELEASE_ASSETS.join("\n"),
        FAILED_RUN: options.failedRun ?? "none",
      },
      stdout: "pipe", stderr: "pipe", windowsHide: true,
    });
    const records = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map((line) => ({ command: line.slice(0, line.lastIndexOf("|")), commits: Number(line.slice(line.lastIndexOf("|") + 1)) }));
    return { exitCode: result.exitCode, stderr: result.stderr.toString(), records, commands: records.map(({ command }) => command) };
  }

  test("proves the credential before the first commit, and uploads only after the release is public", () => {
    const { exitCode, stderr, records, commands } = release([]);
    expect(stderr).not.toContain("release: the VS Code");
    expect(exitCode).toBe(0);
    expect(records.find(({ command }) => command === CHECK)?.commits).toBe(1);
    expect(commands.slice(-3)).toEqual([PUBLISH, UPLOAD, "gh run watch 2 --exit-status --repo wsauret/flywheel"]);
    expect(records.at(-1)?.commits).toBeGreaterThan(1);
    expect(commands.find((command) => command.startsWith("gh release create"))).toContain("dist/flywheel-vscode.vsix");
  }, 60_000);

  test("stops before the first commit when the credential cannot be obtained", () => {
    const { exitCode, stderr, records, commands } = release([], { failedRun: "1" });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("the VS Code Marketplace credential could not be obtained, so nothing was released");
    expect(commands.at(-1)).toBe("gh run watch 1 --exit-status --repo wsauret/flywheel");
    expect(records.at(-1)?.commits).toBe(1);
  }, 60_000);

  test("fails after publication when the upload fails, and prints the retry", () => {
    const { exitCode, stderr, commands } = release([], { failedRun: "2" });
    expect(exitCode).toBe(1);
    expect(commands).toContain(PUBLISH);
    expect(stderr).toContain("release: Flywheel v0.0.1 is public, but the Marketplace is not confirmed");
    expect(stderr).toContain("bun run publish:extension v0.0.1");
  }, 60_000);

  test.each([
    { name: "a dry run", args: ["--dry-run"], repository: "" },
    { name: "a fork's release", args: [], repository: "someone/fork" },
  ])("$name packages the extension and starts no workflow", ({ args, repository }) => {
    const { exitCode, commands } = release(args, { repository });
    expect(exitCode).toBe(0);
    expect(commands.some((command) => command.startsWith("bun run vscode/scripts/package.ts --out "))).toBe(true);
    expect(commands.filter((command) => command.startsWith("gh workflow"))).toEqual([]);
  }, 60_000);

  test.each([
    { name: "the official release", repository: "", warned: true },
    { name: "a fork's release", repository: "someone/fork", warned: false },
  ])("a rollback of $name succeeds and warns only about a published extension", ({ repository, warned }) => {
    const { exitCode, stderr } = release(["--rollback", "v0.0.1"], { repository });
    expect(exitCode).toBe(0);
    expect(stderr.includes("the VS Code Marketplace keeps the newer extension")).toBe(warned);
  }, 60_000);
});
