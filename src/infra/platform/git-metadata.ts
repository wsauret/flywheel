import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Decode a .git file relative to the directory containing the entry.
 * Malformed pointers have no directory. No filesystem access occurs here. */
export function decodeGitDirectory(gitEntry: string, text: string): string | undefined {
  const pointer = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
  return pointer ? resolve(dirname(gitEntry), pointer) : undefined;
}

/** Decode commondir relative to the per-worktree Git directory. An absent
 * or empty entry means that the Git directory is itself the common one. */
function decodeGitCommonDirectory(gitDir: string, text?: string): string {
  return text?.trim() ? resolve(gitDir, text.trim()) : gitDir;
}

export interface GitMetadata {
  readonly gitDir: string;
  /** Shared by a checkout and its linked worktrees. */
  readonly commonDir: string;
}

/** Read one .git entry and its common directory without starting Git.
 * Missing entries return undefined. Other filesystem errors propagate. */
export function readGitMetadata(gitEntry: string): GitMetadata | undefined {
  if (!existsSync(gitEntry)) return undefined;
  const stats = statSync(gitEntry);
  const gitDir = stats.isDirectory() ? gitEntry : stats.isFile() ? decodeGitDirectory(gitEntry, readFileSync(gitEntry, "utf8")) : undefined;
  if (!gitDir) return undefined;
  const commonFile = join(gitDir, "commondir");
  return { gitDir, commonDir: decodeGitCommonDirectory(gitDir, existsSync(commonFile) ? readFileSync(commonFile, "utf8") : undefined) };
}

/** The `.git` entry of the checkout that holds `directory`, or undefined
 *  outside one. A worktree or submodule marks its root with a file rather
 *  than a directory, so both count. */
export function containingGitEntry(directory: string): string | undefined {
  for (let current = resolve(directory); ; current = dirname(current)) {
    const entry = join(current, ".git");
    if (existsSync(entry)) return entry;
    if (dirname(current) === current) return undefined;
  }
}

/** Whether a checkout is a linked worktree, which shares the common directory
 *  of another checkout. A submodule has a directory of its own. */
export function isLinkedWorktree({ gitDir, commonDir }: GitMetadata): boolean {
  return gitDir !== commonDir;
}

/** The repository that a checkout was cloned from, read without starting Git:
 *  its origin without what can differ between two clones of one repository,
 *  which is the protocol, the user with a password, and the `.git` ending.
 *  Undefined without an origin. Includes and address rewrites of the
 *  configuration are not followed. */
export function readGitOrigin({ commonDir }: GitMetadata): string | undefined {
  const config = join(commonDir, "config");
  if (!existsSync(config)) return undefined;
  let inOrigin = false;
  for (const line of readFileSync(config, "utf8").split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(line)?.[1];
    if (section !== undefined) inOrigin = /^remote\s+"origin"$/i.test(section.trim());
    const url = inOrigin ? /^\s*url\s*=\s*"?(.+?)"?\s*$/i.exec(line)?.[1] : undefined;
    if (url !== undefined) return repositoryOf(url);
  }
  return undefined;
}

function repositoryOf(url: string): string {
  return url
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]*@/, "")
    // The short form of ssh, `host:path`, and never a Windows drive.
    .replace(/^([^/:]{2,}):/, "$1/")
    .replace(/(?:\.git)?\/*$/, "");
}
