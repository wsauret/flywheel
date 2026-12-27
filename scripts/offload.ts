/** Runs a command on another machine, in a copy of a repository's exact working
 *  state, to keep its memory, disk, and processor load off this one. It works on
 *  the Git repository that it is called from, in the clone and in each worktree.
 *
 *    bun run offload <command...>      in this repository
 *    git offload <command...>          in any clone that has the alias below
 *
 *  The machine is any SSH host with Docker. Git settings of the clone name it,
 *  so every worktree shares them and no tracked file does:
 *
 *    git config flywheel.computeHost <ssh host>
 *    git config flywheel.computeRecipe <Dockerfile>      default: scripts/offload.Dockerfile
 *    git config alias.offload '!bun --no-env-file <this file>'
 *
 *  The recipe is the one place that states what a repository needs. Its image
 *  has `sh`, Git, the tools of the repository, and a user that can write to
 *  /cache and /work. These labels are optional:
 *
 *    LABEL flywheel.prepare="<shell command that installs the packages>"
 *    LABEL flywheel.run="<more arguments of docker run, separated by spaces>"
 *    LABEL flywheel.inputs="<space-separated paths used to install node_modules>"
 *
 *  Only recipes that list all inputs reuse their checkout and install. They need flock, GNU find and cmp. Other
 *  recipes prepare a fresh clone for each command. A recipe can take the pinned package manager from package.json: "pnpm@1.2.3"
 *  arrives as the build argument PNPM_VERSION=1.2.3.
 *
 *  In this repository, `bun run test` and `bun run lint` send their larger runs
 *  there by themselves, and run here when the host does not answer. A package
 *  script gets the same behavior with `--or-here` before its command.
 *
 *  Each run gets a new Linux container. The container lives on the open standard
 *  input of its `docker run` client, so it also ends when this process is killed
 *  or the connection drops. Git carries the working state, with uncommitted and
 *  new files but without ignored ones, as a commit that no local branch names.
 *  One Docker volume on the host for each repository keeps its Git objects and
 *  package caches, so a later run sends only what changed. */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, fstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { enterValidationLane } from "./validation-lane.js";

const HOST_SETTING = "flywheel.computeHost";
const RECIPE_SETTING = "flywheel.computeRecipe";
const DEFAULT_RECIPE = "scripts/offload.Dockerfile";
/** How long a host that is off or asleep may delay a run that can also run here. */
const CONNECT_SECONDS = 5;
/** Settings of the test and lint runners that the command must also see there. */
const FORWARDED_ENV = ["TEST_SHARDS", "TEST_HANG_GUARD_SECONDS", "TEST_SHARD_TIMINGS", "LINT_CONCURRENCY"] as const;

/** The process that waits for EOF holds the slot lock, not the command. Even a command that closes every inherited
 *  descriptor cannot release the slot. The host lane admits two jobs; another client can also use this Docker host. */
const START = `
set -e
test -d /cache/repo.git || git init --quiet --bare /cache/repo.git
if [ -n "$1" ]; then
  slot=/cache/work-1
  exec 9>"$slot.lock"
  if ! flock -n 9; then
    slot=/cache/work-2
    exec 9>"$slot.lock"
    flock 9
  fi
  echo "$slot" > /work/slot
fi
echo ready
exec cat
`;

/** A slot retains the captured index, never the command's .git. Git uses its stat cache to update only changed files.
 *  The index is also the ready marker: consume it before touching the checkout and publish it only after installation.
 *  A Linux inode's change time covers writes, including ones that restore mtime. Compare package metadata, not every
 *  byte of the install, and discard disposable build caches before the comparison. */
const PREPARE = `
set -e
packages() {
  find . -path ./.git -prune -o -name node_modules -printf '%i %m %p\\0' -o -path '*/node_modules/*' -printf '%i %C@ %p\\0'
}
{
  for ref in state main; do git -C /cache/repo.git update-ref -d "refs/runs/$1/$ref"; done
  if [ -n "$3" ]; then git -C /cache/repo.git update-ref refs/heads/main "$3" 2>/dev/null || true; fi
  install=yes
  if [ -n "$5" ]; then
    slot=$(cat /work/slot)
    echo "$6" > /work/inputs
    git -C /cache/repo.git ls-tree -r "$2" -- $5 >> /work/inputs
    if [ -f "$slot/index" ]; then
      mv "$slot/index" "$slot/index.new"
      if cmp -s /work/inputs "$slot/inputs" && [ -d "$slot/repo" ] && [ ! -L "$slot/repo" ]; then
        cd "$slot/repo"
        rm -rf .git
        if [ -d node_modules ] && [ ! -L node_modules ]; then rm -rf node_modules/.cache; fi
        if packages > /work/packages && cmp -s /work/packages "$slot/packages"; then install=no; fi
        cd ..
      fi
    fi
    if [ "$install" = yes ]; then
      rm -rf "$slot"
      mkdir -p "$slot/repo"
    fi
    cd "$slot/repo"
    git init --quiet
    echo /cache/repo.git/objects > .git/objects/info/alternates
    git remote add origin /cache/repo.git
    if [ "$install" = no ]; then
      mv "$slot/index.new" .git/index
      git clean -qffdx -e node_modules
    fi
    git read-tree --reset -u "$2"
    cp .git/index "$slot/index.new"
    git update-ref --no-deref HEAD "$2^^"
  else
    git clone --quiet --shared --no-checkout /cache/repo.git /work/repo
    cd /work/repo
    git checkout --quiet --detach "$2"
    git reset --quiet --soft "$2^^"
  fi
  git read-tree "$2^"
  if [ -n "$3" ]; then git update-ref refs/remotes/origin/main "$3"; fi
  if [ "$install" = yes ]; then
    sh -c "$4" >/tmp/prepare.log 2>&1 || { cat /tmp/prepare.log >&2; exit 1; }
    rm /tmp/prepare.log
    if [ -n "$5" ]; then
      packages > "$slot/packages"
      mv /work/inputs "$slot/inputs"
    fi
  fi
  if [ -n "$5" ]; then mv "$slot/index.new" "$slot/index"; fi
} </dev/null >&2
shift 6
exec "$@"
`;

class OffloadError extends Error {}

function git(repoRoot: string, args: readonly string[], index = process.env.GIT_INDEX_FILE): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: repoRoot, env: { ...process.env, GIT_INDEX_FILE: index }, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (result.exitCode !== 0) throw new OffloadError(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/** The value of a Git setting of the clone, with a leading `~/` expanded, or undefined. */
function setting(repoRoot: string, name: string): string | undefined {
  const result = Bun.spawnSync(["git", "config", "--type=path", "--get", name], { cwd: repoRoot, stdout: "pipe", stderr: "ignore", windowsHide: true });
  return result.stdout.toString().trim() || undefined;
}

/** Ask Docker over one bounded SSH connection instead of a version probe and Docker's SSH handshake. Only pass
 *  fixed arguments or generated image names here. The Docker client carries arbitrary command and recipe arguments. */
function probe(host: string, ...args: string[]) {
  return Bun.spawnSync(["ssh", "-o", `ConnectTimeout=${CONNECT_SECONDS}`, "-o", "BatchMode=yes", host, "docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 4 * CONNECT_SECONDS * 1000, windowsHide: true });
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

interface RecipeLabels {
  readonly "flywheel.prepare"?: string;
  readonly "flywheel.inputs"?: string;
  readonly "flywheel.run"?: string;
}

interface Machine {
  readonly image: string;
  /** The volume at /cache. Each repository has its own, because recipes differ in their user and in their caches. */
  readonly cache: string;
  readonly prepare: string;
  readonly inputs: string;
  readonly runArgs: readonly string[];
}

/** The machine that the recipe of `repoRoot` describes. Builds its image when the host has none for this recipe and
 *  package manager version. Returns undefined when Docker does not answer. */
function ensureMachine(host: string, docker: readonly string[], repoRoot: string): Machine | undefined {
  const named = setting(repoRoot, RECIPE_SETTING);
  const recipePath = resolve(repoRoot, named ?? DEFAULT_RECIPE);
  if (!existsSync(recipePath)) {
    if (probe(host, "version").exitCode !== 0) return undefined;
    throw new OffloadError(`there is no image recipe at ${recipePath}; name one with \`git config ${RECIPE_SETTING} <Dockerfile>\``);
  }
  const recipe = readFileSync(recipePath, "utf8");
  const clone = basename(dirname(git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
  const cache = named === undefined ? "flywheel-compute" : `flywheel-compute-${clone.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;
  const manifest = join(repoRoot, "package.json");
  const { packageManager }: { packageManager?: string } = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {};
  const [, manager, version] = /^(\w+)@([^+]+)/.exec(packageManager ?? "") ?? [];
  const buildArgs = manager === undefined ? [] : ["--build-arg", `${manager.toUpperCase()}_VERSION=${version}`];
  const image = `${cache}:${createHash("sha256").update(recipe + buildArgs.join("")).digest("hex").slice(0, 12)}`;
  const inspect = () => probe(host, "image", "inspect", "--format", '"{{json .Config.Labels}}"', image);
  let found = inspect();
  if (found.exitCode !== 0) {
    if (found.exitCode === 255 || found.signalCode !== undefined || probe(host, "version").exitCode !== 0) return undefined;
    const build = Bun.spawnSync([...docker, "build", "--quiet", ...buildArgs, "--tag", image, "-"], { stdin: Buffer.from(recipe), stdout: "ignore", stderr: "inherit", windowsHide: true });
    if (build.exitCode !== 0) throw new OffloadError("the image did not build");
    found = inspect();
    if (found.exitCode !== 0) throw new OffloadError("could not inspect the new image");
  }
  const labels: RecipeLabels = JSON.parse(found.stdout.toString()) ?? {};
  return { image, cache, inputs: labels["flywheel.inputs"] ?? "", prepare: labels["flywheel.prepare"] ?? "", runArgs: labels["flywheel.run"]?.split(/\s+/).filter(Boolean) ?? [] };
}

/** Starts the container and resolves once it can take commands. */
async function startContainer(docker: readonly string[], { image, cache, runArgs, inputs }: Machine, name: string) {
  const container = Bun.spawn([...docker, "run", "--rm", "--interactive", "--init", "--name", name, "--volume", `${cache}:/cache`, ...runArgs, image, "sh", "-c", START, "sh", inputs], { stdin: "pipe", stdout: "pipe", stderr: "inherit", windowsHide: true });
  const { value } = await container.stdout.getReader().read();
  if (value === undefined) throw new OffloadError("the container did not start");
  return container;
}

/** Runs `command` at the top of a copy of `repoRoot` on `host`, with this process's output, and returns its exit code,
 *  or 1 after it reports why the run could not start. Returns undefined, having started nothing, when the host does not
 *  answer. The command reads this process's input only when `readsInput` is set. Runs of every worktree and repository
 *  take turns, two at a time, in a validation lane of the host. */
async function offload(host: string, repoRoot: string, command: readonly string[], readsInput: boolean): Promise<number | undefined> {
  const docker = ["docker", "--host", `ssh://${host}`];
  // Every waiting run prints the label of the run ahead, and a command can hold a whole script.
  const label = command.join(" ").replaceAll(/\s+/g, " ").slice(0, 60);
  const leaveLane = await enterValidationLane(label, { kind: "shared", directory: join(tmpdir(), `flywheel-validation-lane-${host}`) });
  let container: Awaited<ReturnType<typeof startContainer>> | undefined;
  try {
    const machine = ensureMachine(host, docker, repoRoot);
    if (machine === undefined) return undefined;
    process.stderr.write(`offload: running on ${host}\n`);
    const state = captureWorkingState(repoRoot);
    const upstream = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", "origin/main"], { cwd: repoRoot, stdout: "pipe", stderr: "ignore", windowsHide: true }).stdout.toString().trim();
    const run = `${process.pid}-${Date.now()}`;
    const name = `flywheel-offload-${run}`;
    container = await startContainer(docker, machine, name);
    const refs = [`${state}:refs/runs/${run}/state`, ...(upstream === "" ? [] : [`${upstream}:refs/runs/${run}/main`])];
    git(repoRoot, ["-c", "protocol.ext.allow=always", "push", "--quiet", "--no-verify", `ext::ssh -T ${host} docker exec -i ${name} %S /cache/repo.git`, ...refs]);
    const env = FORWARDED_ENV.flatMap((key) => process.env[key] === undefined ? [] : ["--env", `${key}=${process.env[key]}`]);
    const proc = Bun.spawn([...docker, "exec", ...(readsInput ? ["--interactive"] : []), ...env, name, "sh", "-c", PREPARE, "sh", run, state, upstream, machine.prepare, machine.inputs, machine.image, ...command], { stdin: readsInput ? "inherit" : "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true });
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
  const host = existsSync(join(repoRoot, "private")) ? undefined : setting(repoRoot, HOST_SETTING);
  if (host === undefined) return;
  const exitCode = await offload(host, repoRoot, command, false);
  if (exitCode !== undefined) process.exit(exitCode);
  process.stderr.write(`offload: ${host} does not answer, so this runs here\n`);
}

/** Whether this process was given input: a pipe, a file, or a socket. A terminal or the null device is none, and a
 *  command such as `rg` then searches its files, as it does here, instead of an empty pipe. */
function hasInput(): boolean {
  return !fstatSync(0).isCharacterDevice();
}

async function main(): Promise<number> {
  const orHere = process.argv[2] === "--or-here";
  const command = process.argv.slice(orHere ? 3 : 2);
  const repoRoot = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const host = setting(repoRoot, HOST_SETTING);
  if (command.length === 0) throw new OffloadError("name the command to run");
  if (host === undefined && !orHere) throw new OffloadError(`this clone names no compute host; set one with \`git config ${HOST_SETTING} <ssh host>\``);
  const exitCode = host === undefined ? undefined : await offload(host, repoRoot, command, !orHere && hasInput());
  if (exitCode !== undefined) return exitCode;
  if (!orHere) throw new OffloadError(`${host} does not answer, or Docker does not run on it`);
  if (host !== undefined) process.stderr.write(`offload: ${host} does not answer, so this runs here\n`);
  return await Bun.spawn([...command], { cwd: repoRoot, stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: true }).exited;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    if (!(error instanceof OffloadError)) throw error;
    process.stderr.write(`offload: ${error.message}\n`);
    process.exit(1);
  }
}
