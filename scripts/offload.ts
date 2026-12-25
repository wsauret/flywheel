/** Runs a command on another machine, in a copy of this checkout's exact
 *  working state, to keep its memory, disk, and processor load off this one.
 *
 *    bun run offload <command...>      such as: bun run offload bun run check:architecture
 *
 *  The machine is any SSH host with Docker, and one Git setting of the clone
 *  names it, so every worktree shares it and no tracked file does:
 *
 *    git config flywheel.computeHost <ssh host>
 *
 *  With that setting, `bun run test` and `bun run lint` send their larger runs
 *  there by themselves, and run here when the host does not answer. A package
 *  script gets the same behavior with `--or-here` before its command.
 *
 *  Each run gets a new Linux container. The container lives on the open standard
 *  input of its `docker run` client, so it also ends when this process is killed
 *  or the connection drops. Git carries the working state, with uncommitted and
 *  new files but without ignored ones, as a commit that no local branch names.
 *  One Docker volume on the host keeps the Git objects and the package caches,
 *  so a later run sends only what changed. */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { enterValidationLane } from "./validation-lane.js";

const HOST_SETTING = "flywheel.computeHost";
const CACHE_VOLUME = "flywheel-compute";
/** How long a host that is off or asleep may delay a run that can also run here. */
const CONNECT_SECONDS = 5;
/** Settings of the test and lint runners that the command must also see there. */
const FORWARDED_ENV = ["TEST_SHARDS", "TEST_HANG_GUARD_SECONDS", "TEST_SHARD_TIMINGS", "LINT_CONCURRENCY"] as const;

/** Runs in the container before the command: `$1` is the run id, `$2` the captured working state, and `$3` origin/main,
 *  or empty when this clone has none. The refs of the run go first: Git keeps unreachable objects for two weeks, far
 *  longer than a run. The shared `main` ref is what the next push builds on, and a run that loses its lock to another
 *  run loses nothing. */
const PREPARE = `
set -e
for ref in state main; do git -C /cache/repo.git update-ref -d "refs/runs/$1/$ref"; done
git clone --quiet --shared --no-checkout /cache/repo.git /work/repo
cd /work/repo
git checkout --quiet --detach "$2"
git reset --quiet --soft "$2^^"
git read-tree "$2^"
if [ -n "$3" ]; then
  git update-ref refs/remotes/origin/main "$3"
  git -C /cache/repo.git update-ref refs/heads/main "$3" 2>/dev/null || true
fi
bun install --frozen-lockfile >/tmp/install.log 2>&1 || { cat /tmp/install.log; exit 1; }
rm /tmp/install.log
shift 3
exec "$@"
`;

class OffloadError extends Error {}

function git(repoRoot: string, args: readonly string[], index = process.env.GIT_INDEX_FILE): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: repoRoot, env: { ...process.env, GIT_INDEX_FILE: index }, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new OffloadError(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** The SSH host that this clone names for its heavy runs, or undefined. */
function computeHost(repoRoot: string): string | undefined {
  const result = Bun.spawnSync(["git", "config", "--get", HOST_SETTING], { cwd: repoRoot, stdout: "pipe", stderr: "ignore", windowsHide: true });
  return result.stdout.toString().trim() || undefined;
}

/** Docker's own SSH connection retries for a minute and a half, so ask first. */
function answers(host: string): boolean {
  const result = Bun.spawnSync(["ssh", "-o", `ConnectTimeout=${CONNECT_SECONDS}`, "-o", "BatchMode=yes", host, "docker version"], { stdout: "ignore", stderr: "ignore", timeout: 4 * CONNECT_SECONDS * 1000, windowsHide: true });
  return result.exitCode === 0;
}

/** Records the working state as a commit that no ref names, and returns its id: its tree holds every file that Git does
 *  not ignore, its parent holds the index, and the parent of that is HEAD. It works on a private copy of the index, so
 *  the caller's index stays as it is. Throws while the index has merge conflicts. */
export function captureWorkingState(repoRoot: string): string {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-offload-"));
  try {
    const index = join(directory, "index");
    copyFileSync(git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"]), index);
    const commit = (parent: string): string => git(repoRoot, ["commit-tree", git(repoRoot, ["write-tree"], index), "-p", parent, "-m", "working state"]);
    const staged = commit("HEAD");
    git(repoRoot, ["add", "--all"], index);
    return commit(staged);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** Builds the image when the host has none for this recipe and Bun version. */
async function ensureImage(docker: readonly string[], repoRoot: string): Promise<string> {
  const recipe = await Bun.file(fileURLToPath(new URL("offload.Dockerfile", import.meta.url))).text();
  const { packageManager }: { packageManager: string } = await Bun.file(join(repoRoot, "package.json")).json();
  const bunVersion = packageManager.replace("bun@", "");
  const image = `${CACHE_VOLUME}:${createHash("sha256").update(recipe + bunVersion).digest("hex").slice(0, 12)}`;
  if (Bun.spawnSync([...docker, "image", "inspect", image], { stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode === 0) return image;
  const build = Bun.spawnSync([...docker, "build", "--quiet", "--build-arg", `BUN_VERSION=${bunVersion}`, "--tag", image, "-"], { stdin: Buffer.from(recipe), stdout: "ignore", stderr: "inherit", windowsHide: true });
  if (build.exitCode !== 0) throw new OffloadError("the image did not build");
  return image;
}

/** Starts the container and resolves once it can take commands. */
async function startContainer(docker: readonly string[], image: string, name: string) {
  const container = Bun.spawn([...docker, "run", "--rm", "--interactive", "--init", "--name", name, "--volume", `${CACHE_VOLUME}:/cache`, image, "sh", "-c", "echo ready; exec cat"], { stdin: "pipe", stdout: "pipe", stderr: "inherit", windowsHide: true });
  const { value } = await container.stdout.getReader().read();
  if (value === undefined) throw new OffloadError("the container did not start");
  return container;
}

/** Runs `command` at the top of a copy of `repoRoot` on `host`, with this process's output, and returns its exit code,
 *  or 1 after it reports why the run could not start. Returns undefined, having started nothing, when the host does not
 *  answer. Runs of every worktree take turns, two at a time, in a validation lane of the host. */
async function offload(host: string, repoRoot: string, command: readonly string[]): Promise<number | undefined> {
  const docker = ["docker", "--host", `ssh://${host}`];
  // Every waiting run prints the label of the run ahead, and a command can hold a whole script.
  const label = command.join(" ").replaceAll(/\s+/g, " ").slice(0, 60);
  const leaveLane = await enterValidationLane(label, { kind: "shared", directory: join(tmpdir(), `flywheel-validation-lane-${host}`) });
  let container: Awaited<ReturnType<typeof startContainer>> | undefined;
  try {
    if (!answers(host)) return undefined;
    process.stderr.write(`offload: running on ${host}\n`);
    const state = captureWorkingState(repoRoot);
    const upstream = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "origin/main"], { cwd: repoRoot, stdout: "pipe", stderr: "ignore", windowsHide: true }).stdout.toString().trim();
    const run = `${process.pid}-${Date.now()}`;
    const name = `flywheel-offload-${run}`;
    container = await startContainer(docker, await ensureImage(docker, repoRoot), name);
    const refs = [`${state}:refs/runs/${run}/state`, ...(upstream === "" ? [] : [`${upstream}:refs/runs/${run}/main`])];
    git(repoRoot, ["-c", "protocol.ext.allow=always", "push", "--quiet", "--no-verify", `ext::${docker.join(" ")} exec -i ${name} %S /cache/repo.git`, ...refs]);
    const env = FORWARDED_ENV.flatMap((key) => process.env[key] === undefined ? [] : ["--env", `${key}=${process.env[key]}`]);
    const proc = Bun.spawn([...docker, "exec", ...env, name, "sh", "-c", PREPARE, "sh", run, state, upstream, ...command], { stdin: "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true });
    return await proc.exited;
  } catch (error) {
    if (!(error instanceof OffloadError)) throw error;
    process.stderr.write(`offload: ${error.message}\n`);
    return 1;
  } finally {
    await container?.stdin.end();
    await container?.exited;
    leaveLane();
  }
}

/** Ends this process with the result of `command` on the compute host. Returns when the run belongs on this machine: the
 *  clone names no host, the host does not answer, or the checkout has the maintainer's ignored `private/` folder, which
 *  the test and lint runners also judge and Git does not carry. */
export async function offloadGate(repoRoot: string, command: readonly string[]): Promise<void> {
  const host = existsSync(join(repoRoot, "private")) ? undefined : computeHost(repoRoot);
  if (host === undefined) return;
  const exitCode = await offload(host, repoRoot, command);
  if (exitCode !== undefined) process.exit(exitCode);
  process.stderr.write(`offload: ${host} does not answer, so this runs here\n`);
}

async function main(): Promise<number> {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const orHere = process.argv[2] === "--or-here";
  const command = process.argv.slice(orHere ? 3 : 2);
  const host = computeHost(repoRoot);
  let problem = `${host} does not answer, or Docker does not run on it`;
  if (command.length === 0) problem = "name a command, such as `bun run offload bun run check:architecture`";
  else if (host === undefined && !orHere) problem = `this clone names no compute host; set one with \`git config ${HOST_SETTING} <ssh host>\``;
  else {
    const exitCode = host === undefined ? undefined : await offload(host, repoRoot, command);
    if (exitCode !== undefined) return exitCode;
    if (orHere) {
      if (host !== undefined) process.stderr.write(`offload: ${host} does not answer, so this runs here\n`);
      return await Bun.spawn([...command], { cwd: repoRoot, stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: true }).exited;
    }
  }
  process.stderr.write(`offload: ${problem}\n`);
  return 1;
}

if (import.meta.main) process.exit(await main());
