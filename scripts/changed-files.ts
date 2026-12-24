export interface ChangedFiles {
  readonly mergeBase: string;
  /** Repository-relative `/`-separated paths, sorted. */
  readonly paths: readonly string[];
}

function git(cwd: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

/** The files that differ from the merge base of HEAD and `base`: committed,
 *  staged, unstaged, and untracked files that are not ignored. Deleted files
 *  are left out. `repoRoot` is the top of the work tree, and `under` limits the
 *  result to one directory of it. Throws when Git cannot resolve `base`. */
export function changedFiles(repoRoot: string, base: string, under = "."): ChangedFiles {
  const mergeBase = git(repoRoot, ["merge-base", "HEAD", base]).trim();
  const paths = [
    git(repoRoot, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", mergeBase, "--", under]),
    git(repoRoot, ["ls-files", "-z", "--others", "--exclude-standard", "--", under]),
  ].flatMap((output) => output.split("\0").filter((path) => path !== ""));
  return { mergeBase, paths: [...new Set(paths)].sort() };
}
