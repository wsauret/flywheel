import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { temporaryDirectories } from "../../helpers/directories.js";

const hooksPath = resolve(import.meta.dir, "../../../.githooks");
const temporaryDirectory = temporaryDirectories();

function repository() {
  const cwd = temporaryDirectory("fw-commit-msg-");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", `core.hooksPath=${hooksPath}`, ...args], {
      cwd,
      // `true` closes the editor at once and keeps the message that Git prepared.
      env: { ...process.env, GIT_EDITOR: "true" },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
  };
  const commit = (content: string, ...args: string[]) => {
    writeFileSync(join(cwd, "a.txt"), content);
    git("add", "a.txt");
    return git("commit", "--quiet", ...args);
  };
  git("init", "--quiet", "--initial-branch=main");
  return { cwd, git, commit, subjects: () => git("log", "--format=%s").stdout.split("\n") };
}

describe("commit-msg hook", () => {
  it("refuses a message that breaks the changelog contract and says why", () => {
    const { git, commit } = repository();
    const refused = commit("one\n", "-m", "Added a thing.");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("the header does not parse as <type>(<scope>)?: <subject>");
    expect(git("rev-parse", "--verify", "--quiet", "HEAD").exitCode).not.toBe(0);
  });

  it("accepts a valid message silently, also between comment lines and above the verbose diff", () => {
    const { cwd, commit, subjects } = repository();
    const draft = join(cwd, "draft");
    writeFileSync(draft, "# Explain the change.\n\nfix: change a thing\n");
    expect(commit("one\n", "-m", "feat: add a thing")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(commit("two\n", "--verbose", "--edit", "--file", draft)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(subjects()).toEqual(["fix: change a thing", "feat: add a thing"]);
  });

  it("lets the temporary message of a squash through", () => {
    const { commit, subjects } = repository();
    commit("one\n", "-m", "feat: add a thing");
    expect(commit("two\n", "--squash", "HEAD").exitCode).toBe(0);
    expect(subjects()).toEqual(["squash! feat: add a thing", "feat: add a thing"]);
  });
});
