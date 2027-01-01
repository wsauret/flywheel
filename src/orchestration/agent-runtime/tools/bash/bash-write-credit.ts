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
import { expandShellWord } from "./policy/bash-write-words.js";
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

/** Observe only literal Git locations. Commit arguments after the subcommand
 *  do not determine the repository, but worktree arguments do. */
export function repositoryCommands(command: string, resolved: ResolvedShellCommands | undefined) {
  if (!resolved || resolved.hasError) return /\bworktree\s+add\b/.test(command) ? [undefined] : [];
  return resolved.commands.flatMap<readonly string[] | undefined>(({ effective, cwd }) => {
    if (!effective || shellExecutable(effective.name) !== "git" || classifyGitArgv(effective.args).kind === "read") return [];
    const index = gitSubcommandIndex(effective.args);
    if (index < 0 || cwd === null) return [undefined];
    const args = cwd ? ["-C", cwd] : [];
    const count = effective.args[index] === "worktree" ? effective.rawArgs.length : index + 1;
    for (const raw of effective.rawArgs.slice(0, count)) {
      const word = expandShellWord(raw, () => null, resolved.dialect ?? "bash");
      if (!word || word.wildcard !== undefined) return [undefined];
      args.push(word.value);
    }
    return [args];
  });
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
