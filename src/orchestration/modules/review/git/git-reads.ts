import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { ChangedFile, ChangedFiles } from "../../../../protocol/git/diff/tree-model.js"
import type { ReviewTotals } from "../../../../protocol/modules/review/index.js"
import { changedFiles, nameStatus, numStats } from "./git-parse.js"
import { Git, GitRefused, LIST_MAX_BYTES, type GitRefusal } from "./git-run.js"
import { grouped, innermostOf, newFolderCandidates, underAny } from "./new-folders.js"

/** What a review reads from Git. Each read starts its own bounded processes, answers a refusal with its reason, and
 *  never answers an empty result for a read that failed. An aborted read ends its processes and rejects with the
 *  reason of the signal. */

export const COMMITS_MAX = 200
const FILES_MAX = 3_000
export const PATCH_MAX_BYTES = 1024 * 1024

export type GitAnswer<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly refusal: GitRefusal }

/** The two immutable trees held by the session frame. */
export interface ReviewRange {
  readonly from: string
  readonly to: string
}

interface FilePatch {
  /** A unified diff. */
  readonly text: string
  /** The patch passed `PATCH_MAX_BYTES`, and `text` ends at the last whole line before it. */
  readonly cut: boolean
}

type PatchedFile = Pick<ChangedFile, "path" | "previous" | "status">

export interface GitReads {
  /** The files that `range` changes, only those under `folder` when it is given. A folder that the range makes with
   *  `NEW_FOLDER_FILES` files or more stands in `folders` in place of its files. */
  files(root: string, range: ReviewRange, signal: AbortSignal, folder?: string): Promise<GitAnswer<ChangedFiles>>
  /** The size of all that `range` changes, with no list of its files. */
  totals(root: string, range: ReviewRange, signal: AbortSignal): Promise<GitAnswer<ReviewTotals>>
  /** The patch of one file that `files` answered, with every line of the file as context when `whole` is true. */
  patch(root: string, range: ReviewRange, file: PatchedFile, signal: AbortSignal, whole?: boolean): Promise<GitAnswer<FilePatch>>
}

export function createGitReads(command: OwnedCommandRunner, isolated?: { readonly [name: string]: string }): GitReads {
  const read = async <Value>(cwd: string, signal: AbortSignal, run: (git: Git) => Promise<Value>): Promise<GitAnswer<Value>> => {
    try {
      return { ok: true, value: await run(new Git(cwd, command, signal, isolated)) }
    } catch (error) {
      if (error instanceof GitRefused) return { ok: false, refusal: error.refusal }
      throw error
    }
  }
  return {
    files: (root, range, signal, folder) => read(root, signal, (git) => filesOf(git, range, folder)),
    totals: (root, range, signal) => read(root, signal, (git) => totalsOf(git, range)),
    patch: (root, range, file, signal, whole = false) => read(root, signal, (git) => patchOf(git, range, file, whole)),
  }
}

/** A submodule's own configuration can name filters, and only Git inside it reads that. So its uncommitted changes stay
 *  out, and a changed submodule shows as its two commits. */
const OWN_FILES = "--ignore-submodules=dirty"
const DIFF = ["diff-tree", "-r", "--no-ext-diff", "--no-textconv", OWN_FILES, "--submodule=short", "-M"]

/** A whole id, so Git never reads it as an option or as another kind of name. */
export const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function endsOf({ from, to }: ReviewRange) {
  for (const revision of [from, to]) if (!COMMIT_ID.test(revision)) throw new GitRefused({ kind: "revision-gone", revision })
  return [from, to] as const
}

async function filesOf(git: Git, range: ReviewRange, folder: string | undefined): Promise<ChangedFiles> {
  const ends = endsOf(range)
  const paths = folder === undefined ? [] : [folder]
  const [statuses, counts] = await Promise.all([
    listOf(git, [...DIFF, "--name-status", "-z", ...ends, "--", ...paths]),
    listOf(git, [...DIFF, "--numstat", "-z", ...ends, "--", ...paths]),
  ])
  // A cut list can end inside the record of a rename, before its new path.
  const all = changedFiles(nameStatus(statuses.text), numStats(counts.text)).filter(file => file.path !== "")
  const { files, folders } = folder === undefined
    ? grouped(all, await newFolders(git, ends[0], all))
    : { files: all, folders: [] }
  return {
    files: files.slice(0, FILES_MAX),
    folders: folders.slice(0, FILES_MAX),
    cut: files.length > FILES_MAX || folders.length > FILES_MAX || statuses.cut || counts.cut,
  }
}

/** Git leaves out a count that is zero, and prints nothing for equal trees. */
async function totalsOf(git: Git, range: ReviewRange): Promise<ReviewTotals> {
  const { stdout } = await git.run([...DIFF, "--shortstat", ...endsOf(range), "--"], 1024)
  const count = (unit: string) => Number(new RegExp(`(\\d+) ${unit}`).exec(stdout)?.[1] ?? 0)
  return { files: count("file"), additions: count("insertion"), deletions: count("deletion") }
}

/** The whole records of a command whose records end with a NUL. */
async function listOf(git: Git, args: readonly string[]): Promise<{ readonly text: string; readonly cut: boolean }> {
  const { stdout, cut } = await git.run(args, LIST_MAX_BYTES)
  return { text: cut ? stdout.slice(0, stdout.lastIndexOf("\0") + 1) : stdout, cut }
}

/** The topmost folders that the tree `before` does not have, among those that hold enough added files and no other
 *  change, with their counts. It asks from the top down, because `ls-tree` given a folder and one inside it answers only
 *  the inner one, and the folders inside a new one are new too. */
async function newFolders(git: Git, before: string, files: readonly ChangedFile[]): Promise<ReadonlyMap<string, number>> {
  const byDepth = newFolderCandidates(files, undefined)
  const found = new Map<string, number>()
  for (const candidates of byDepth) {
    const asked = [...candidates].filter(([path]) => !underAny(path, found))
    if (asked.length === 0) continue
    const { stdout } = await git.run(["ls-tree", "-d", "--name-only", "-z", before, "--", ...asked.map(([path]) => path)], LIST_MAX_BYTES)
    const existed = new Set(stdout.split("\0"))
    for (const [path, count] of asked) if (!existed.has(path)) found.set(path, count)
  }
  return innermostOf(found, byDepth)
}

const WHOLE_FILE = "--unified=1000000000"

async function patchOf(git: Git, range: ReviewRange, file: PatchedFile, whole: boolean): Promise<FilePatch> {
  const diff = [...DIFF, "--patch", "--no-color", whole ? WHOLE_FILE : "--unified=3"]
  const ends = endsOf(range)
  const paths = file.previous === undefined ? [file.path] : [file.previous, file.path]
  const patch = wholeLines(await git.run([...diff, ...ends, "--", ...paths], PATCH_MAX_BYTES))
  // Git emits a deletion and an addition for a type change. Keep both sets of
  // hunks under one header for the single-file patch reader.
  if (file.status !== "typechange") return patch
  const [before, after] = patch.text.split("\ndiff --git ")
  if (!before || !after) return patch
  const next = after.indexOf("\n@@ ")
  return { ...patch, text: before + (next < 0 ? "\n" : after.slice(next)) }
}

function wholeLines({ stdout, cut }: { readonly stdout: string; readonly cut: boolean }): FilePatch {
  return { text: cut ? stdout.slice(0, stdout.lastIndexOf("\n") + 1) : stdout, cut }
}
