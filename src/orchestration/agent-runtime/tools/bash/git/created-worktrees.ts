import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, sep } from "node:path";
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js";
import { registeredWorktreeRoots } from "../policy/bash-write-roots.js";

const log = Log.create({ service: "created-worktrees" });

/** A command that can create a worktree, as plain text, so that variables,
 *  redirects, pipes, and `bash -c` all count. Only such a command pays for the
 *  registry reads of `track`. */
const WORKTREE_ADD = /\bworktree\s+add\b/;

/** What ends a path component in a command: white space, a path separator, a
 *  quote, or a shell operator. */
const SHELL_WORD_END = /[\s/\\"'`;&|()<>=]+/;

const GIT_TIMEOUT_MS = 30_000;

/** How far the reminders of one recorded worktree went (ARCH-TOOLS-060): none
 *  named it yet, one named it while it held unpublished work, or one named it
 *  as published, after which no reminder names it again. */
export type WorktreeReminderStage = "none" | "unpublished" | "published";

/** One recorded worktree, and how far its reminders went. */
export interface CreatedWorktree {
  readonly path: string;
  readonly reminded: WorktreeReminderStage;
}

/** The worktrees that one reminder names, by what it tells the agent. */
interface DueWorktrees {
  readonly unpublished: readonly string[];
  readonly published: readonly string[];
}

/** The Git worktrees that a session's commands created, for the runtime's
 *  worktree reminder (ARCH-TOOLS-060). A planned replacement carries the
 *  record to the next build through `entries` and `adopt`. */
export interface CreatedWorktrees {
  /** Starts watching one command that runs in `cwd`: it reads the worktree
   *  registry of the repository of `cwd` now, and the returned settle, called
   *  when the command exits, records each worktree that the registry gained,
   *  or only those that the command names when it names at least one.
   *  A command that cannot add a worktree is not watched. */
  track(command: string, cwd: string): (() => void) | undefined;
  /** Asks Git, in each recorded worktree that a reminder can still name,
   *  whether it is published: no uncommitted or untracked change, and every
   *  commit on a remote branch (ARCH-DIRECTORIES-016). The checks of several
   *  worktrees run in parallel, and no Git runs while no recorded worktree
   *  awaits a reminder. A removed worktree is forgotten. Never rejects: a
   *  check that fails counts as unpublished. */
  refresh(runGit: OwnedCommandRunner): Promise<void>;
  /** The recorded worktrees that Git still registers and that a reminder
   *  names now, by the published state of the last `refresh`: an unpublished
   *  one that no reminder named and that does not contain `executionCwd`, the
   *  directory the chat works in, and a published one that no reminder named
   *  as published, wherever the chat works. So a worktree is named at most
   *  twice, and once only when it is published at its first naming. Each one
   *  returned is marked named; a removed one is forgotten. */
  remind(executionCwd: string): DueWorktrees;
  /** The record, for a planned replacement to hand over. */
  entries(): readonly CreatedWorktree[];
  /** Takes over the record that a previous build handed over. */
  adopt(entries: readonly CreatedWorktree[]): void;
}

const STAGE_ORDER: readonly WorktreeReminderStage[] = ["none", "unpublished", "published"];

export function createCreatedWorktrees(): CreatedWorktrees {
  // Each recorded path, how far its reminders went, and whether the last refresh found it published.
  const recorded = new Map<string, { reminded: WorktreeReminderStage; published: boolean }>();
  return {
    track(command, cwd) {
      if (!WORKTREE_ADD.test(command)) return undefined;
      // Creation is what the run proves, not what the command text predicts:
      // a skipped or failed add, or an add of a path that exists, gains
      // nothing. Another session can add a worktree in the same repository
      // while this command runs, so when the text names a gained root, only
      // the named ones count. A path that the command computed is in no text,
      // so without a named root every gained one counts. The whole name must
      // match, because parallel worktrees often share the start of theirs.
      const words = new Set(command.split(SHELL_WORD_END));
      const before = new Set(registeredRoots(cwd));
      return () => {
        const gained = registeredRoots(cwd).filter((root) => !before.has(root));
        const named = gained.filter((root) => words.has(basename(root)));
        for (const root of named.length > 0 ? named : gained) recorded.set(root, { reminded: "none", published: false });
      };
    },
    async refresh(runGit) {
      const awaiting = [...recorded].filter(([path, entry]) => {
        if (entry.reminded === "published") return false;
        if (isRegisteredWorktree(path)) return true;
        recorded.delete(path);
        return false;
      });
      await Promise.all(awaiting.map(async ([path, entry]) => { entry.published = await isPublished(path, runGit); }));
    },
    remind(executionCwd) {
      const unpublished: string[] = [];
      const published: string[] = [];
      for (const [path, entry] of recorded) {
        if (entry.reminded === "published") continue;
        if (!entry.published && (entry.reminded === "unpublished" || contains(path, executionCwd))) continue;
        if (!isRegisteredWorktree(path)) {
          recorded.delete(path);
          continue;
        }
        if (entry.published) published.push(path);
        else unpublished.push(path);
        entry.reminded = entry.published ? "published" : "unpublished";
      }
      return { unpublished, published };
    },
    entries: () => [...recorded].map(([path, { reminded }]) => ({ path, reminded })),
    adopt(entries) {
      for (const { path, reminded } of entries) {
        const held = recorded.get(path)?.reminded ?? "none";
        recorded.set(path, { reminded: STAGE_ORDER.indexOf(held) > STAGE_ORDER.indexOf(reminded) ? held : reminded, published: false });
      }
    },
  };
}

/** Whether the worktree at `path` holds no unpublished work: Git lists no
 *  tracked or untracked change in it, ignored files aside, and no commit of
 *  its `HEAD` is missing from every remote branch. The status takes no
 *  optional index lock, so it never makes a command of the agent's fail. */
async function isPublished(path: string, runGit: OwnedCommandRunner): Promise<boolean> {
  try {
    const [status, unpushed] = await Promise.all([
      runGit(["git", "--no-optional-locks", "-C", path, "status", "--porcelain", "--untracked-files=all"], { timeoutMs: GIT_TIMEOUT_MS }),
      runGit(["git", "-C", path, "rev-list", "--count", "HEAD", "--not", "--remotes"], { timeoutMs: GIT_TIMEOUT_MS }),
    ]);
    return status.exitCode === 0 && status.stdout === "" && unpushed.exitCode === 0 && unpushed.stdout.trim() === "0";
  } catch (err) {
    log.debug("the published check of a created worktree failed", { error: errorMessage(err) });
    return false;
  }
}

/** The resolved roots that the worktree registry of the repository of
 *  `directory` lists, read without starting Git, as the write guard reads
 *  them. Git records the resolved path, which a symlinked parent, such as a
 *  macOS temporary directory, changes. Metadata that cannot be read lists
 *  nothing, so the reminder names no worktree that the agent cannot remove. */
function registeredRoots(directory: string): readonly string[] {
  try {
    return registeredWorktreeRoots(directory).flatMap((root) => existsSync(root) ? [realpathSync(root)] : []);
  } catch {
    return [];
  }
}

/** Both paths are canonical: a recorded root is resolved, and so is every
 *  execution directory that the runtime selects. */
function contains(root: string, directory: string): boolean {
  const inner = relative(root, directory);
  return inner === "" || (inner !== ".." && !inner.startsWith(`..${sep}`) && !isAbsolute(inner));
}

function isRegisteredWorktree(path: string): boolean {
  return existsSync(path) && registeredRoots(path).includes(path);
}
