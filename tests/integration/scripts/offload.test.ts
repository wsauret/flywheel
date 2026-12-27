import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { captureWorkingState } from "../../../scripts/offload.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporary = temporaryDirectories();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trimEnd();
}

function repository(): string {
  const repo = temporary("offload-");
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.com");
  return repo;
}

test("the captured commits hold the files, the index, and HEAD apart, and leave the caller's checkout as it was", () => {
  const repo = repository();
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

/** Stands in for Docker on the host: it runs the container's commands on this machine, with the paths of the container
 *  below the folder that holds this script. Like Docker, it gives a command the caller's input only with -i. */
const DOCKER = `#!/bin/sh
root=$(dirname "$0")/..
shift 2
echo "$*" | head -n 1 >> "$root/docker.log"
verb=$1; shift
input=/dev/null
case $verb in
  image) cat "$root/labels"; exit ;;
  run) rm -rf "$root/work"; mkdir -p "$root/cache" "$root/work"; input=/dev/stdin; while [ "$1" != sh ]; do shift; done ;;
  exec) while :; do case $1 in -i|--interactive) input=/dev/stdin; shift ;; --env) shift 2 ;; *) shift; break ;; esac; done ;;
esac
for arg; do
  shift
  set -- "$@" "$(printf %s "$arg" | sed "s#/cache#$root/cache#g; s#/work/#$root/work/#g; s#/tmp/prepare#$root/prepare#g")"
done
unset $(git rev-parse --local-env-vars)
if [ $input = /dev/stdin ]; then exec "$@"; else exec "$@" </dev/null; fi
`;

// The stand-ins for the programs `docker` and `ssh` are shell scripts, which Windows does not start by name.
describe.skipIf(process.platform === "win32")("a run on the host", () => {
  const script = fileURLToPath(new URL("../../../scripts/offload.ts", import.meta.url));

  function host(labels: { "flywheel.prepare": string; "flywheel.inputs"?: string; "flywheel.run"?: string }) {
    const machine = temporary("offload-host-");
    mkdirSync(join(machine, "bin"));
    writeFileSync(join(machine, "bin/docker"), DOCKER, { mode: 0o755 });
    writeFileSync(join(machine, "labels"), JSON.stringify(labels));
    writeFileSync(join(machine, "bin/ssh"), '#!/bin/sh\nwhile [ "$1" != docker ]; do shift; done\nshift\nexec docker --host stub "$@"\n', { mode: 0o755 });
    writeFileSync(join(machine, "Dockerfile"), "FROM scratch\n");
    const clone = repository();
    git(clone, "commit", "--quiet", "--allow-empty", "-m", "base");
    git(clone, "config", "flywheel.computeHost", "host");
    git(clone, "config", "flywheel.computeRecipe", join(machine, "Dockerfile"));
    git(clone, "config", "alias.offload", `!'${process.execPath}' --no-env-file '${script}'`);
    const worktree = join(machine, "worktree");
    git(clone, "worktree", "add", "--quiet", "--detach", worktree);
    mkdirSync(join(worktree, "folder"));
    writeFileSync(join(worktree, "folder/new"), "from the worktree\n");
    function run(args: readonly string[], input: Buffer | "ignore" = "ignore") {
      const result = Bun.spawnSync(["git", "offload", ...args], { cwd: join(worktree, "folder"), stdin: input, stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, TMPDIR: machine, PATH: `${join(machine, "bin")}${delimiter}${process.env.PATH}` } });
      return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), docker: readFileSync(join(machine, "docker.log"), "utf8").trimEnd().split("\n") };
    }
    return { worktree, run };
  }

  test.skipIf(process.platform !== "linux")("reuses a clean install but not a changed or failed one, and restores the snapshot after a dirty command", () => {
    const { worktree, run } = host({
      "flywheel.inputs": "package.json scripts/patch-deps.ts",
      "flywheel.prepare": "mkdir node_modules; echo prepared >> /cache/count; cp scripts/patch-deps.ts node_modules/output; ! grep -q fail node_modules/output",
    });
    mkdirSync(join(worktree, "scripts"));
    const patch = join(worktree, "scripts/patch-deps.ts");
    writeFileSync(patch, "first\n");
    const check = "cat node_modules/output; wc -l < /cache/count";
    writeFileSync(join(worktree, "removed"), "not in the next snapshot");
    const dirty = "echo bad > folder/new; touch stray; git config local.bad true; git add -A; mkdir node_modules/.cache; touch node_modules/.cache/build";
    expect(run(["sh", "-ec", `${check}; ${dirty}`])).toMatchObject({ exitCode: 0, stdout: "first\n1\n" });
    rmSync(join(worktree, "removed"));
    writeFileSync(join(worktree, "other"), "staged");
    git(worktree, "add", "other");
    writeFileSync(join(worktree, "other"), "unstaged");
    const snapshot = "test ! -e removed; test ! -e stray; test ! -e node_modules/.cache/build; ! git config local.bad; cat folder/new; git show :other; cat other";
    expect(run(["sh", "-ec", `${snapshot}; ${check}; echo bad > node_modules/output`])).toMatchObject({ exitCode: 0, stdout: "from the worktree\nstagedunstagedfirst\n1\n" });
    expect(run(["sh", "-ec", check])).toMatchObject({ exitCode: 0, stdout: "first\n2\n" });
    writeFileSync(patch, "fail\n");
    expect(run(["echo", "not run"])).toMatchObject({ exitCode: 1, stdout: "" });
    writeFileSync(patch, "first\n");
    expect(run(["sh", "-ec", check])).toMatchObject({ exitCode: 0, stdout: "first\n4\n" });
  });

  function gitOffload(args: readonly string[], input: Buffer | "ignore") {
    return host({ "flywheel.prepare": "cat > prepared", "flywheel.run": "--network host" }).run(args, input);
  }

  test("gives the command the whole input, its exact arguments, and the files of the calling worktree, and writes only its output", () => {
    const result = gitOffload(["sh", "-c", 'cat folder/new; echo "$1"; cat; exit 7', "sh", 'two  spaces "$HOME"'], Buffer.from("piped input"));
    expect(result).toMatchObject({ exitCode: 7, stdout: 'from the worktree\ntwo  spaces "$HOME"\npiped input' });
    expect(result.docker.find((line) => line.startsWith("run "))).toContain(" --network host flywheel-compute-offload-");
  });

  test("opens no input for a command that got none", () => {
    const result = gitOffload(["cat"], "ignore");
    expect(result).toMatchObject({ exitCode: 0, stdout: "" });
    expect(result.docker.at(-1)).toStartWith("exec flywheel-offload-");
  });

  test("a gate that can also run here ignores its input", () => {
    expect(gitOffload(["--or-here", "cat"], Buffer.from("not for the gate"))).toMatchObject({ exitCode: 0, stdout: "" });
  });
});
