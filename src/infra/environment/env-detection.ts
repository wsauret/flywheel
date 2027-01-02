/**
 * Environment detection.
 *
 * One snapshot of what the host looks like to an agent: the working directory,
 * the shell, the OS, and the git state of the directory work happens in. The
 * repository file probe runs as an owned command.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, readFileSync, statSync, watch, type FSWatcher, type Stats } from "node:fs";
import { exists, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { OwnedCommandRunner } from "../owned-command.js";

const REPO_SNAPSHOT_FILE_LIMIT = 20;

const REPO_SNAPSHOT_UNAVAILABLE = "git ls-files failed";

/** What one directory pair looks like to an agent at one read. */
interface EnvSnapshot {
  /** The `<env>` block the system prompt renders. */
  readonly envBlock: string;
}

/** The two directory authorities a snapshot describes (ARCH-DIRECTORIES-001). A snapshot is
 *  keyed by both: the same execution directory under a different project is a
 *  different environment, and reusing one for the other would be wrong. */
interface EnvScope {
  readonly projectRoot: string;
  readonly executionCwd: string;
}

export type EnvCaptureResolver = (scope: EnvScope) => Promise<EnvSnapshot>;

/** The shell that the environment facts name. A macOS or Linux host without `SHELL`, such as a container, is named by the
 *  shell that Flywheel's commands run in, which the Claude engine names there too: two names would state the
 *  environment again at a rotation and break the cached history. */
export function detectShell(): string {
  return process.env.SHELL ?? process.env.ComSpec ?? process.env.COMSPEC ?? (process.platform === "win32" ? "unknown" : "bash");
}

/**
 * The local calendar date of `now` as `YYYY-MM-DD`: the person's own clock in their time zone, which is also the date
 * that the Claude engine states. Every date that a model sees comes from here.
 *
 * On macOS and Linux the zone is the zone of this process, which `TZ` sets, and Flywheel gives the engine the same zone
 * (`localDateZone`). On Windows the zone is the Windows system zone, whatever `TZ` names: the bundled engine on Windows
 * dates in the system zone and ignores `TZ`, so a date in any other zone would disagree with the engine's own.
 */
export function localDate(now: Date = new Date()): string {
  const { year, month, day } = process.platform === "win32" ? windowsSystemDate(now) : { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The IANA zone that a child process needs in `TZ` to state the date that `localDate` states. On Windows there is
 *  none: `localDate` follows the system zone, and so does every process there that gets no `TZ`. */
export function localDateZone(): string | undefined {
  return process.platform === "win32" ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

let kernel32: ReturnType<typeof openTimeApi> | undefined;

function openTimeApi() {
  return dlopen("kernel32.dll", {
    SystemTimeToTzSpecificLocalTime: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
}

/** The calendar date of `now` in the active Windows system zone. Windows reads that zone itself and never reads `TZ`,
 *  so a change of the system zone applies to the next date. The call takes microseconds and starts no process. */
function windowsSystemDate(now: Date) {
  kernel32 ??= openTimeApi();
  // SYSTEMTIME: year, month, day of the week (which the call ignores), day, hour, minute, second, millisecond.
  const utc = Uint16Array.of(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
  const local = new Uint16Array(8);
  // With no zone given, the call converts in the active system zone, with its daylight saving rules.
  if (!kernel32.symbols.SystemTimeToTzSpecificLocalTime(null, ptr(utc), ptr(local))) throw new Error("SystemTimeToTzSpecificLocalTime could not convert the current time");
  const [year = 0, month = 0, , day = 0] = local;
  return { year, month, day };
}

/** What a directory is to Git, for an agent that works in it. */
interface GitStatus {
  /** The directory is anywhere inside a Git working tree. */
  readonly repository: boolean;
  /** The directory belongs to a linked Git worktree, including its subdirectories. */
  readonly worktree: boolean;
}

const heldGitStatuses = new Map<string, GitStatus>();

/** Reads the Git status of `cwd` again, with no file call on the calling thread, and holds it for `heldGitStatus`.
 *  Every model step awaits this before it states the environment, so a directory that became or stopped being a
 *  repository is stated at the next step. */
export async function refreshGitStatus(cwd: string): Promise<void> {
  const directory = await locateGitDirectory(cwd);
  heldGitStatuses.set(cwd, { repository: directory !== undefined, worktree: directory !== undefined && await exists(commonDirectoryFile(directory)) });
}

/** The Git status of `cwd` that `refreshGitStatus` read last. A directory that no step refreshed is read now, on the
 *  calling thread. */
export function heldGitStatus(cwd: string): GitStatus {
  const held = heldGitStatuses.get(cwd);
  if (held) return held;
  const directory = findGitDirectory(cwd);
  const status = { repository: directory !== undefined, worktree: directory !== undefined && existsSync(commonDirectoryFile(directory)) };
  heldGitStatuses.set(cwd, status);
  return status;
}

/** The branch that the text of Git's canonical HEAD names. A detached repository has no branch. */
function branchOf(head: string): string | undefined {
  const prefix = "ref: refs/heads/";
  const reference = head.trim();
  return reference.startsWith(prefix) ? reference.slice(prefix.length) || undefined : undefined;
}

/** Reads the branch on the calling thread. An unavailable repository has none. */
function readGitBranch(headFile: string): string | undefined {
  try { return branchOf(readFileSync(headFile, "utf8")); } catch { return undefined; }
}

/** Publishes a directory's current branch, linked worktree root, and subsequent HEAD changes. The returned
 *  disposer stops the poll and releases the directory watcher.
 *
 *  Two observers, because neither alone is both correct and prompt. Git
 *  publishes a branch change by renaming `HEAD.lock` over `HEAD`, which
 *  replaces the file a watch was bound to, so only a poll survives it on any
 *  platform. But a poll's interval is a floor on how long the change takes to
 *  surface, and under load it is far more than that: a busy machine starves
 *  the poller for seconds. Watching the directory the replacement lands in
 *  reports it as it happens where the platform supports that, and the poll
 *  remains the guarantee where it does not.
 *
 *  The poll reads HEAD, with no file call on the calling thread, and compares it
 *  with the branch last published, which this function read before it returned.
 *  Neither filesystem watch can be that guarantee: each arms after the call
 *  returns, and a replacement that lands first is lost to it. A directory watch misses it outright, and `watchFile`
 *  takes the replaced file as its baseline and reports no change.
 *
 *  Publication is deduplicated, so two observers seeing one replacement
 *  publish it once and rewriting HEAD with the branch it already named
 *  publishes nothing. */
export function observeGitDirectory(cwd: string, publish: (view: { readonly branch?: string; readonly worktreeRoot?: string }) => void): () => void {
  const gitDirectory = findGitDirectory(cwd);
  const worktreeRoot = gitDirectory && existsSync(commonDirectoryFile(gitDirectory)) ? gitDirectory.root : undefined;
  const report = (branch: string | undefined) => publish({ ...(branch === undefined ? {} : { branch }), ...(worktreeRoot === undefined ? {} : { worktreeRoot }) });
  if (!gitDirectory) {
    report(undefined);
    return () => {};
  }
  const headFile = join(gitDirectory.gitDirectory, "HEAD");
  let published = readGitBranch(headFile);
  report(published);

  let reading = false;
  let disposed = false;
  const refresh = async () => {
    // One read at a time, so a file system that stops for seconds collects no reads. The next poll sees what lands during one.
    if (reading) return;
    reading = true;
    const branch = await readFile(headFile, "utf8").then(branchOf, () => undefined);
    reading = false;
    if (disposed || branch === published) return;
    published = branch;
    report(branch);
  };
  const poll = setInterval(() => { void refresh(); }, 100);
  poll.unref();

  let directoryWatcher: FSWatcher | undefined;
  try {
    directoryWatcher = watch(gitDirectory.gitDirectory, { persistent: false }, (_event, name) => {
      // A platform that reports no filename reports every change here, and
      // reading HEAD again is cheap enough to answer either way.
      if (name === null || name === undefined || name.toString() === "HEAD") void refresh();
    });
    // A watch that fails later is a lost optimisation, not a lost guarantee.
    directoryWatcher.on("error", () => {});
  } catch {
    // Some filesystems support no directory watch at all. The poll covers it.
  }

  return () => {
    disposed = true;
    clearInterval(poll);
    directoryWatcher?.close();
  };
}

interface GitDirectory {
  readonly gitDirectory: string;
  /** The working tree that holds the `.git` entry. */
  readonly root: string;
}

/** The file that only the Git directory of a linked worktree holds. */
const commonDirectoryFile = ({ gitDirectory }: GitDirectory): string => join(gitDirectory, "commondir");

/** The directories where the Git working tree that holds `cwd` can start.
 *  @yields {string} `cwd`, then each directory above it. */
function* candidateRoots(cwd: string): Generator<string, void> {
  let current = resolve(cwd);
  while (true) {
    yield current;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** The Git directory that the `.git` entry of `root` names: the entry itself, or the target of a pointer file. */
function gitDirectoryAt(root: string, marker: Stats, pointer: string | undefined): GitDirectory | undefined {
  if (marker.isDirectory()) return { gitDirectory: join(root, ".git"), root };
  const target = pointer?.trim().startsWith("gitdir:") ? pointer.trim().slice("gitdir:".length).trim() : "";
  return target ? { gitDirectory: isAbsolute(target) ? target : resolve(root, target), root } : undefined;
}

function findGitDirectory(cwd: string): GitDirectory | undefined {
  for (const root of candidateRoots(cwd)) {
    const marker = join(root, ".git");
    try {
      const stats = statSync(marker);
      const found = gitDirectoryAt(root, stats, stats.isFile() ? readFileSync(marker, "utf8") : undefined);
      if (found) return found;
    } catch {
      // A directory without Git metadata is a normal search step.
    }
  }
  return undefined;
}

/** `findGitDirectory` with no file call on the calling thread. */
async function locateGitDirectory(cwd: string): Promise<GitDirectory | undefined> {
  for (const root of candidateRoots(cwd)) {
    const marker = join(root, ".git");
    try {
      const stats = await stat(marker);
      const found = gitDirectoryAt(root, stats, stats.isFile() ? await readFile(marker, "utf8") : undefined);
      if (found) return found;
    } catch {
      // A directory without Git metadata is a normal search step.
    }
  }
  return undefined;
}

/** Resolves the environment of a directory pair. The directory facts are probed once for the life of the resolver. */
export function createEnvCaptureResolver(run: OwnedCommandRunner): EnvCaptureResolver {
  // One probe per directory pair, held as the operation that produces it:
  // every reader of one environment joins the probe already running instead of
  // starting a second, and readers that arrive later get the settled answer.
  // The map belongs to this resolver, so a scope with different launch
  // authority never reads another scope's environment.
  const probes = new Map<string, Promise<string>>();

  return async (scope) => {
    const key = `${scope.projectRoot}\u0000${scope.executionCwd}`;
    let probe = probes.get(key);
    if (probe === undefined) {
      // A probe that could not run at all (a closed scope, a missing git) is
      // dropped rather than remembered, so the next read retries instead of
      // inheriting one refusal for the life of the resolver.
      probe = probeDirectory(run, scope.executionCwd);
      probe.catch(() => { probes.delete(key); });
      probes.set(key, probe);
    }
    return { envBlock: await probe };
  };
}

/** The `<env>` block of a directory: the host facts that the opening environment reminder of a context does not
 *  state. That reminder and the date reminder own the working directory, the git state, the platform, the shell, the
 *  OS release, and the date, because they also state each later change (ARCH-CONTEXT-042), while this block keeps the
 *  text of the context's opening (ARCH-CONTEXT-044). */
async function probeDirectory(run: OwnedCommandRunner, cwd: string): Promise<string> {
  const lines = [
    ...(await locateGitDirectory(cwd) ? [`Repo snapshot: ${await repoSnapshot(run, cwd)}`] : []),
    `Architecture: ${process.arch}`,
  ];
  return `<env>\n${lines.join("\n")}\n</env>`;
}

/** Up to the repository's first 20 tracked files. The snapshot states no count, not even the sample size: the total
 *  changes with almost every commit, and the env block must stay byte-stable for the life of a context so that the
 *  prompt cache holds (ARCH-CONTEXT-044). Fewer than five files still marks a greenfield repository. */
async function repoSnapshot(run: OwnedCommandRunner, cwd: string): Promise<string> {
  const result = await run(["git", "ls-files"], { cwd });
  if (result.exitCode !== 0) return REPO_SNAPSHOT_UNAVAILABLE;
  const files = result.stdout.trim().split("\n").filter(Boolean);
  const sample = files.slice(0, REPO_SNAPSHOT_FILE_LIMIT);

  if (files.length === 0) return "Greenfield repo (no tracked files)";
  if (files.length < 5) return `Greenfield repo: ${sample.join(", ")}`;
  return `Tracked file sample: ${sample.join(", ")}`;
}