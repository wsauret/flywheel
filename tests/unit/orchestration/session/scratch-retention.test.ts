import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureSessionDir, resolveSessionDir, PRIVATE_COPY_RECORD } from "../../../../src/infra/platform/files/paths";
import type { OwnedCommandRunner } from "../../../../src/infra/owned-command";
import { mutationGitDirectoryName, mutationGitRuntimeExists, prepareMutationGitEnvironment } from "../../../../src/orchestration/agent-runtime/tools/bash/git/bash-git-wrapper";
import { sweepIdleScratch } from "../../../../src/orchestration/session/persistence/storage/session-artifacts";
import { temporaryDirectories } from "../../../helpers/directories";
import type { ContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import { openExistingStateDirectory, projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The sweep's retention contract: an entry over 100 MiB that nobody wrote to
 *  for 3 days goes, and one pass removes at most 200 Git shim folders. */
const SCRATCH_IDLE_DAYS = 3;
const SCRATCH_ENTRY_LIMIT_BYTES = 100 * 1024 * 1024;
const MUTATION_GIT_REMOVALS_PER_SWEEP = 200;
const temporaryDirectory = temporaryDirectories();
const mutationGit = { current: mutationGitDirectoryName(process.execPath, process.platform), runtimeExists: mutationGitRuntimeExists };

/** A sparse file: its size counts toward the limit without writing the bytes. */
function plantFile(file: string, bytes: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "w");
  try {
    fs.ftruncateSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

function scratchOf(projectRoot: string, sessionId: string): string {
  ensureSessionDir(sessionId, projectStateDir(projectRoot));
  return path.join(resolveSessionDir(sessionId, projectStateDir(projectRoot)), "scratch");
}

function recordingGit() {
  const commands: (readonly string[])[] = [];
  const runGit: OwnedCommandRunner = async (command) => {
    commands.push(command);
    return { exitCode: 0, stdoutBytes: new Uint8Array(), stdout: "", stderr: "", timedOut: false };
  };
  return { runGit, commands };
}

// A write is dated by its change time, which no tool can set back, so the
// files below are all written now and the sweep runs at a later `now`.
const idleNow = (): number => Date.now() + (SCRATCH_IDLE_DAYS + 1) * DAY_MS;
const LARGE = SCRATCH_ENTRY_LIMIT_BYTES + 1;

describe("the idle scratch sweep", () => {
  it("removes a large entry only after the idle window, and keeps small entries and links to large files", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-idle");
    const pack = plantFile(path.join(scratch, "clone", "objects", "pack.bin"), LARGE);
    const outside = plantFile(path.join(temporaryDirectory("flywheel-scratch-outside-"), "big.bin"), LARGE);
    const linked = path.join(scratch, "linked", "big.bin");
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(outside, linked);
    const script = plantFile(path.join(scratch, "audit.ts"), 4_096);
    const { runGit } = recordingGit();

    const fresh = await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + (SCRATCH_IDLE_DAYS - 1) * DAY_MS, signal: new AbortController().signal, runGit, mutationGit });
    expect(fresh.removedEntries).toBe(0);
    expect(fs.existsSync(pack)).toBe(true);

    const swept = await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit });

    expect(fs.existsSync(path.join(scratch, "clone"))).toBe(false);
    expect(fs.existsSync(script)).toBe(true);
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
    expect(swept.removedEntries).toBe(1);
    expect(swept.removedBytes).toBeGreaterThanOrEqual(LARGE);
  });

  it("judges each private copy on its own", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-edits");
    plantFile(path.join(scratch, "mutations", "copy-large", "tree", "dist.bin"), LARGE);
    plantFile(path.join(scratch, "mutations", "copy-large", PRIVATE_COPY_RECORD), 64);
    const small = plantFile(path.join(scratch, "mutations", "copy-small", "tree", "a.ts"), 128);
    plantFile(path.join(scratch, "mutations", "copy-small", PRIVATE_COPY_RECORD), 64);
    const { runGit } = recordingGit();

    await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit });

    expect(fs.existsSync(path.join(scratch, "mutations", "copy-large"))).toBe(false);
    expect(fs.existsSync(small)).toBe(true);
  });

  it("removes a private copy without its record after an hour, whatever its size", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-unfinished");
    plantFile(path.join(scratch, "mutations", "unfinished", "tree", "a.ts"), 128);
    const recorded = plantFile(path.join(scratch, "mutations", "recorded", PRIVATE_COPY_RECORD), 64);
    const { runGit } = recordingGit();
    const sweep = (after: number) => sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + after, signal: new AbortController().signal, runGit, mutationGit });

    // A copy still being taken has no record yet either; it keeps writing.
    expect((await sweep(10 * 60 * 1000)).removedEntries).toBe(0);
    expect((await sweep(2 * 60 * 60 * 1000)).removedEntries).toBe(1);

    expect(fs.existsSync(path.join(scratch, "mutations", "unfinished"))).toBe(false);
    expect(fs.existsSync(recorded)).toBe(true);
  });

  it("removes what an interrupted deletion left in the ignored folder after an hour, also while other copies are deleted there", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-interrupted");
    const ignored = path.join(scratch, "mutations", ".ubd");
    plantFile(path.join(ignored, "interrupted", "tree", "a.ts"), 128);
    const recorded = plantFile(path.join(scratch, "mutations", "recorded", PRIVATE_COPY_RECORD), 64);
    const { runGit } = recordingGit();
    const sweep = (after: number) => sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + after, signal: new AbortController().signal, runGit, mutationGit });
    const hour = 60 * 60 * 1000;

    expect((await sweep(hour / 6)).removedEntries).toBe(0);
    // Another deletion renamed its copy into the folder a moment before the sweep.
    const running = path.join(ignored, "running");
    fs.mkdirSync(running);
    const recent = new Date(Date.now() + 2 * hour);
    for (const written of [running, ignored]) fs.utimesSync(written, recent, recent);
    expect((await sweep(2 * hour)).removedEntries).toBe(1);
    expect(fs.readdirSync(ignored)).toEqual(["running"]);

    // The folder itself goes once no deletion uses it.
    await sweep(4 * hour);
    expect(fs.existsSync(ignored)).toBe(false);
    expect(fs.existsSync(recorded)).toBe(true);
  });

  it.each([["darwin", ["mutations/.ubd/unfinished"]], ["linux", ["mutations/unfinished"]]] as const)("deletes a copy that no discard finished where %s sends the fewest file events", async (platform, expected) => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-unfinished");
    plantFile(path.join(scratch, "mutations", "unfinished", "tree", "a.ts"), 128);
    const probe = openExistingStateDirectory(projectStateDir(projectRoot));
    if (!probe) throw new Error("The planted project has no state directory");
    const removed: string[] = [];
    const directoryType: ContainedDirectory = Object.getPrototypeOf(probe);
    const removeTree = directoryType.removeTree;
    using _removals = spyOn(directoryType, "removeTree").mockImplementation(function (this: ContainedDirectory, name: string) {
      removed.push(path.relative(fs.realpathSync(scratch), path.join(this.canonicalPath(), name)).split(path.sep).join("/"));
      removeTree.call(this, name);
    });
    probe.close();
    const { runGit } = recordingGit();

    await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + 2 * 60 * 60 * 1000, signal: new AbortController().signal, runGit, mutationGit, platform });

    expect(removed).toEqual([...expected]);
    expect(fs.existsSync(path.join(scratch, "mutations", "unfinished"))).toBe(false);
  });

  it("removes a link in place of the ignored folder without following it, and still sweeps the other copies", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const mutations = path.join(scratchOf(projectRoot, "session-linked"), "mutations");
    plantFile(path.join(mutations, "unfinished", "tree", "a.ts"), 128);
    const kept = plantFile(path.join(temporaryDirectory("flywheel-scratch-outside-"), "copy", "a.ts"), 128);
    fs.symlinkSync(path.dirname(path.dirname(kept)), path.join(mutations, ".ubd"), "junction");
    const { runGit } = recordingGit();

    await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + 2 * 60 * 60 * 1000, signal: new AbortController().signal, runGit, mutationGit });

    expect(fs.existsSync(path.join(mutations, "unfinished"))).toBe(false);
    // macOS may have made a real, empty folder in its place.
    expect(fs.lstatSync(path.join(mutations, ".ubd"), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
  });

  it("removes each idle Git shim folder whatever its size, and keeps a fresh one and the current runtime's", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-shims");
    const shims = path.join(scratch, "mutation-git");
    plantFile(path.join(shims, "0b6c6a0e-legacy-per-command", "git"), 128);
    const current = plantFile(path.join(shims, mutationGitDirectoryName(process.execPath, process.platform), "git"), 128);
    const { runGit } = recordingGit();

    expect((await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: Date.now() + (SCRATCH_IDLE_DAYS - 1) * DAY_MS, signal: new AbortController().signal, runGit, mutationGit })).removedEntries).toBe(0);
    expect((await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit })).removedEntries).toBe(1);

    expect(fs.existsSync(path.join(shims, "0b6c6a0e-legacy-per-command"))).toBe(false);
    expect(fs.existsSync(current)).toBe(true);
  });

  it("keeps the idle Git shim folder of a runtime that still exists, and removes the one whose runtime is gone", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratchDir = scratchOf(projectRoot, "session-builds");
    const builds = temporaryDirectory("flywheel-scratch-builds-");
    const realGit = Bun.which("git");
    expect(realGit).not.toBeNull();
    const install = (execPath: string): string => {
      prepareMutationGitEnvironment({ env: { PATH: path.dirname(realGit ?? "") }, cwd: projectRoot, scratchDir, platform: "darwin", execPath });
      return path.join(scratchDir, "mutation-git", mutationGitDirectoryName(execPath, "darwin"));
    };
    const kept = install(plantFile(path.join(builds, "kept", "flywheel-bin"), 1));
    const collectedRuntime = plantFile(path.join(builds, "collected", "flywheel-bin"), 1);
    const collected = install(collectedRuntime);
    fs.rmSync(path.dirname(collectedRuntime), { recursive: true });
    const { runGit } = recordingGit();

    expect((await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit })).removedEntries).toBe(1);

    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(collected)).toBe(false);
  });

  it("removes at most a fixed number of Git shim folders in one pass and leaves the rest for later passes", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const shims = path.join(scratchOf(projectRoot, "session-backlog"), "mutation-git");
    for (let index = 0; index <= MUTATION_GIT_REMOVALS_PER_SWEEP; index += 1) plantFile(path.join(shims, `legacy-${index}`, "git"), 1);
    const { runGit } = recordingGit();
    const sweep = () => sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit });

    expect((await sweep()).removedEntries).toBe(MUTATION_GIT_REMOVALS_PER_SWEEP);
    expect(fs.readdirSync(shims)).toHaveLength(1);
    expect((await sweep()).removedEntries).toBe(1);
  });

  it("removes the registration of a linked worktree inside a removed entry", async () => {
    const projectRoot = temporaryDirectory("flywheel-scratch-retention-");
    const scratch = scratchOf(projectRoot, "session-worktree");
    const worktree = path.join(scratch, "bench", "sources", "candidate");
    plantFile(path.join(worktree, "dist.bin"), LARGE);
    const repository = temporaryDirectory("flywheel-scratch-repo-");
    // Git writes the pointer as an absolute path with forward slashes on every platform.
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${repository.replaceAll("\\", "/")}/.git/worktrees/candidate\n`);
    const { runGit, commands } = recordingGit();

    await sweepIdleScratch({ stateDir: projectStateDir(projectRoot), now: idleNow(), signal: new AbortController().signal, runGit, mutationGit });

    expect(commands).toEqual([["git", "--git-dir", path.join(repository, ".git"), "worktree", "remove", "--force", "--force", fs.realpathSync(projectRoot) + worktree.slice(projectRoot.length)]]);
    expect(fs.existsSync(path.join(scratch, "bench"))).toBe(false);
  });
});
