import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureWorkingState } from "../../../scripts/offload.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporary = temporaryDirectories();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trimEnd();
}

test("the captured commits hold the files, the index, and HEAD apart, and leave the caller's checkout as it was", () => {
  const repo = temporary("offload-");
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.com");
  for (const name of ["edited", "deleted", "staged-then-edited"]) writeFileSync(join(repo, name), "old\n");
  writeFileSync(join(repo, ".gitignore"), "ignored\n");
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "-m", "base");
  writeFileSync(join(repo, "edited"), "new\n");
  rmSync(join(repo, "deleted"));
  writeFileSync(join(repo, "staged-then-edited"), "staged\n");
  writeFileSync(join(repo, "staged-new"), "new\n");
  git(repo, "add", "staged-then-edited", "staged-new");
  writeFileSync(join(repo, "staged-then-edited"), "edited again\n");
  mkdirSync(join(repo, "folder"));
  writeFileSync(join(repo, "folder/untracked"), "new\n");
  writeFileSync(join(repo, "ignored"), "secret\n");
  const before = [git(repo, "status", "--porcelain"), git(repo, "for-each-ref"), git(repo, "rev-parse", "HEAD")];

  const state = captureWorkingState(repo);

  expect(git(repo, "ls-tree", "-r", "--name-only", state).split("\n")).toEqual([".gitignore", "edited", "folder/untracked", "staged-new", "staged-then-edited"]);
  expect(git(repo, "show", `${state}:edited`)).toBe("new");
  expect(git(repo, "show", `${state}:staged-then-edited`)).toBe("edited again");
  expect(git(repo, "rev-parse", `${state}^^{tree}`)).toBe(git(repo, "write-tree"));
  expect(git(repo, "rev-parse", `${state}^^`)).toBe(before[2]!);
  expect([git(repo, "status", "--porcelain"), git(repo, "for-each-ref"), git(repo, "rev-parse", "HEAD")]).toEqual(before);
});
