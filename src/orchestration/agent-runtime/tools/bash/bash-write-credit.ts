/** Credits an agent in Git AI with what a plain shell command wrote. A file edit tool publishes the text of a file
 *  before and after its change, and so does the landing of a `mutates` command. A plain command writes the files
 *  itself, so this module reads the files that the command names before it starts and again after it returns.
 *
 *  Attribution observes a command: nothing here changes its result, and no file enters the session's file changes. */

import { lstat, readFile, stat } from "node:fs/promises";

import { errnoCode } from "../../../../infra/platform/files/system-error.js";
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js";
import { settleFileMutationArtifact } from "../edit/file-mutation-artifact.js";
import type { ToolContext } from "../types.js";
import { MAX_NAMED_FILES, namedPaths } from "./bash-file-reads.js";
import { classifyGitArgv } from "./git/bash-git-policy.js";
import { expandShellWord, type ShellDialect } from "./policy/bash-write-words.js";
import { gitSubcommand, gitSubcommandIndex } from "./policy/bash-command-parts.js";
import { placedShellWrites, type ResolvedShellCommands } from "./policy/bash-command-policy.js";
import { shellExecutable } from "./policy/bash-write-effects.js";

const MAX_FILE_BYTES = 1_024 * 1_024;

/** Git commands that write files with the text of a commit, an index, or a stash, which the agent did not write. */
const WORK_TREE_REWRITES = new Set(["am", "checkout", "cherry-pick", "merge", "mv", "pull", "rebase", "reset", "restore", "revert", "rm", "stash", "switch"]);

/** The subcommand of each Git command of a call that can change the repository. git-ai gives no credit for a change
 *  that it learns of after the commit, so a call with one starts after the reports of the earlier changes. */
export function gitChanges(resolved: ResolvedShellCommands | undefined): (string | null)[] {
  return resolved?.commands.flatMap(({ written, effective }) => {
    const { name, args } = effective ?? written;
    return shellExecutable(name) === "git" && classifyGitArgv(args).kind !== "read" ? [gitSubcommand(args)] : [];
  }) ?? [];
}

/** The Git commands that can move the HEAD of a checkout or the branch of a remote, or add or remove a checkout. */
const CHECKOUT_COMMANDS = ["am", "checkout", "cherry-pick", "commit", "merge", "pull", "push", "rebase", "reset", "revert", "switch", "worktree"];
/** The Git commands that change only the files or the index of a checkout. */
const FILE_COMMANDS = new Set(["add", "apply", "clean", "mv", "restore", "rm", "stash"]);
const CHECKOUT_COMMAND = new RegExp(`\\bgit\\b[^\\n;&|]*?\\s(${CHECKOUT_COMMANDS.join("|")})\\b`, "g");

/** The arguments of each Git command of a call that can change a checkout, after a `-C` for its directory, once for each
 *  way that it can run. An empty word stands for one that only the shell knows, also for the directory. Words after the
 *  subcommand do not determine the repository, but those of `worktree` do, and those of `push` say what it publishes. */
export function repositoryCommands(command: string, resolved: ResolvedShellCommands | undefined): (readonly string[])[] {
  const commands = !resolved || resolved.hasError
    ? [...command.matchAll(CHECKOUT_COMMAND)].map(([, name = ""]) => ["-C", "", name, ...(name === "push" ? [""] : name === "worktree" ? ["add", ""] : [])])
    : resolved.commands.flatMap(({ effective, placements }) => {
      if (!effective || shellExecutable(effective.name) !== "git" || classifyGitArgv(effective.args).kind === "read") return [];
      const name = gitSubcommand(effective.args);
      if (name !== null && /^[\w-]+$/.test(name) && !FILE_COMMANDS.has(name) && !CHECKOUT_COMMANDS.includes(name)) return [];
      const args = effective.rawArgs.map(raw => literalWord(raw, resolved.dialect ?? "bash"));
      // The walk that finds the places can end before the command.
      const ways = placements?.length ? placements : [{ cwd: placements && null, args }];
      return ways.map(placedGitCommand);
    });
  return [...new Map(commands.map(args => [JSON.stringify(args), args])).values()];
}

function literalWord(raw: string, dialect: ShellDialect): string | null {
  const word = expandShellWord(raw, () => null, dialect);
  return word && word.wildcard === undefined ? word.value : null;
}

function placedGitCommand({ cwd, args }: { readonly cwd: string | null | undefined; readonly args: readonly (string | null)[] }): readonly string[] {
  const words = args.map(arg => arg ?? "");
  const subcommand = gitSubcommandIndex(words);
  const isWhole = words[subcommand] === "worktree" || words[subcommand] === "push";
  return [...(cwd === undefined ? [] : ["-C", cwd ?? ""]), ...(isWhole ? words : words.slice(0, subcommand + 1))];
}

/** Reads the files that `command` can write, and returns the settle that reads them again and passes each changed one
 *  on under the call of `context`. Undefined when the call carries no identity, when the command did not parse, and
 *  when Git rewrites files in it. */
export async function observeWrittenFiles(command: string, resolved: ResolvedShellCommands | undefined, context: ToolContext): Promise<(() => Promise<void>) | undefined> {
  if (!context.attributionIdentity || !resolved || gitChanges(resolved).some((name) => name !== null && WORK_TREE_REWRITES.has(name))) return undefined;
  const paths = new Set([...await placedShellWrites(command, context.executionCwd), ...await existingNamedFiles(command, context.executionCwd)]);
  const before = await Promise.all([...paths].map(async (path) => ({ path, bytes: await fileBytes(path) })));
  return async () => {
    await Promise.all(before.map(async ({ path, bytes }) => {
      const after = await fileBytes(path);
      if (!bytes || !after || bytes.equals(after)) return;
      // The shell analysis places a Windows path in lower case, and git-ai compares paths as Git spells them.
      settleFileMutationArtifact(context, { path: await resolveCanonicalMutationPath(path), beforeContent: bytes, afterContent: after });
    }));
  };
}

async function existingNamedFiles(command: string, executionCwd: string): Promise<ReadonlySet<string>> {
  const files = new Set<string>();
  for await (const path of namedPaths(command, executionCwd)) {
    if (!await stat(path).then((info) => info.isFile(), () => false)) continue;
    files.add(await resolveCanonicalMutationPath(path));
    if (files.size === MAX_NAMED_FILES) break;
  }
  return files;
}

/** The bytes of a regular file of at most 1 MiB, no bytes for a file that does not exist, or undefined. */
async function fileBytes(path: string): Promise<Buffer | undefined> {
  try {
    const info = await lstat(path);
    return info.isFile() && info.size <= MAX_FILE_BYTES ? await readFile(path) : undefined;
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? Buffer.alloc(0) : undefined;
  }
}
