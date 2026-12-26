import { isUtf8 } from "node:buffer"
import { appendFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { OwnedCommandOptions, OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"

/** What the private Git directories of both computers share: the one of a project's work tree on the project's computer
 *  (`landing/private-repository.ts`), and the one that holds the files of a cloud machine (`tool-host/files/host-work.ts`). */

export const GIT_TIMEOUT_MS = 10 * 60_000
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024 * 1024 - 1
/** Git writes a pack of fewer objects as loose objects, as its own receive does. */
const LOOSE_OBJECTS = 100
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Entries that Git could not read, such as a file without read permission. */
export interface UnreadEntries {
  readonly unread: readonly string[]
  /** Those that are nested repositories without a commit. One with a commit is an entry. */
  readonly nested: ReadonlySet<string>
}

/** Every file is its exact bytes: no line ending, filter, or encoding conversion on either side. */
const EXACT_BYTES = "* -text -filter -ident -working-tree-encoding\n"

/** Repository settings that would redirect or change a command come from the person's shell, never from here. */
export function cleanEnvironment(keepConfiguration: boolean): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) || (keepConfiguration && /^GIT_CONFIG/i.test(name))))
}

/** A Git directory of Flywheel's own beside a work tree. No setting of a person or a computer reaches its commands, and
 *  every file is its exact bytes. One owner uses it, one step at a time. */
export class GitDirectory {
  constructor(readonly gitDir: string, readonly root: string, protected readonly run: OwnedCommandRunner) {}

  protected git(args: readonly string[], options?: OwnedCommandOptions, accepted?: readonly number[]): Promise<OwnedCommandResult> {
    return privateGit(this.run, this.gitDir, undefined, args, options, accepted)
  }

  /** Runs a command that looks at the files of the work tree, or that writes the index that later readings use. Git cannot
   *  tell a file that changed again in the second of its reading by its time. It marks such an entry when it writes the
   *  index, for which it must find the file. Without the mark, an edit of the same size stays unseen in every later reading. */
  protected atRoot(args: readonly string[], options?: OwnedCommandOptions, accepted?: readonly number[]): Promise<OwnedCommandResult> {
    return privateGit(this.run, this.gitDir, this.root, args, { cwd: this.root, ...options }, accepted)
  }

  protected async line(args: readonly string[], options?: OwnedCommandOptions): Promise<string> {
    return (await this.git(args, options)).stdout.trim()
  }

  /** Brings the index to the files of the work tree that Git does not ignore, and answers the entries that it could not
   *  read. An ignored file that the index holds already stays in it. */
  protected async addFiles(pathspecs: readonly string[]): Promise<UnreadEntries> {
    // Exit 1 states that some entries could not be read, and that the rest were.
    const added = await this.atRoot(["add", "--all", "--ignore-errors", "--", ".", ...pathspecs], {}, [0, 1])
    // Git 2.47 names a nested repository without a commit only in the second of these messages, and 2.54 in both.
    const failed = [...added.stderr.matchAll(/^error: (?:unable to index file '(.*)'|'(.*)' does not have a commit checked out)$/gm)].map(([, file, repository]) => ({ file, repository }))
    return {
      unread: [...new Set(failed.map(({ file, repository }) => file ?? repository ?? ""))],
      nested: new Set(failed.flatMap(({ repository }) => repository === undefined ? [] : [repository.replace(/\/$/, "")])),
    }
  }

  /** The tree of the index. Git also writes the index here, to keep the trees that it computed. */
  protected async writeTree(): Promise<string> {
    return (await this.atRoot(["write-tree"])).stdout.trim()
  }

  protected async commitTree(tree: string, ...parents: readonly string[]): Promise<string> {
    return this.line(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", "directory"])
  }

  /** The literal NUL-separated paths in an index take the versions in `base`, including their absence. */
  protected async restoreIndex(base: string, paths: Uint8Array, env?: NodeJS.ProcessEnv): Promise<void> {
    await this.atRoot(["restore", "--staged", `--source=${base}`, "--pathspec-from-file=-", "--pathspec-file-nul"], {
      env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, stdinBytes: paths,
    })
  }

  /** Commits `tree` with the given paths as they were in `base`, including their absence. Neither the work tree nor the
   *  index used for later reads changes. */
  async commitWithoutChanges(tree: string, base: string, paths: readonly string[]): Promise<string> {
    const index = join(this.gitDir, "filtered-index")
    const env = { GIT_INDEX_FILE: index }
    try {
      await this.git(["read-tree", tree], { env })
      await this.restoreIndex(base, Buffer.from(`${paths.join("\0")}\0`), env)
      return await this.commitTree(await this.line(["write-tree"], { env }))
    } finally {
      await rm(index, { force: true })
    }
  }

  /** Every entry of a tree or a commit. */
  async entries(tree: string): Promise<Map<string, TreeEntry>> {
    return parseTree((await this.git(["ls-tree", "-r", "-z", tree])).stdoutBytes)
  }

  /** Points each ref at a commit, or removes it, all or none. */
  protected async updateRefs(refs: readonly { readonly ref: string; readonly commit: string | undefined }[]): Promise<void> {
    if (refs.length > 0) await this.git(["update-ref", "--stdin"], { stdin: refs.map(({ ref, commit }) => commit === undefined ? `delete ${ref}\n` : `update ${ref} ${commit}\n`).join("") })
  }

  /** Stores the objects of `pack`. Of an `untrusted` one Git checks each object first: its format, its names, and that
   *  every object it names is here. Git then refuses a name that leaves its directory or that a file system reads as
   *  `.git`, and also some objects that old projects have in their history. */
  async unpack(pack: Uint8Array, source: "trusted" | "untrusted"): Promise<void> {
    const count = pack.byteLength < 12 ? 0 : new DataView(pack.buffer, pack.byteOffset, pack.byteLength).getUint32(8)
    const store = count < LOOSE_OBJECTS ? ["unpack-objects", "-q"] : ["index-pack", "--stdin", "--fix-thin"]
    await this.git([...store, ...(source === "untrusted" ? ["--strict"] : [])], { stdinBytes: pack })
  }

  /** The objects of `commit` that a holder of `have` lacks, as a pack that `unpack` accepts there. */
  async pack(commit: string, have: readonly string[]): Promise<Uint8Array> {
    const pack = await this.packWithin(MAX_ANSWER_BYTES, commit, have)
    if (!pack) throw new Error("A pack of Git objects is larger than one answer can be")
    return pack
  }

  /** As `pack`, or undefined for a pack of more than `maxBytes`. */
  async packWithin(maxBytes: number, commit: string, have: readonly string[]): Promise<Uint8Array | undefined> {
    if (![commit, ...have].every(id => COMMIT_ID.test(id))) throw new Error("The name of a captured state is not a commit id")
    // The tree is named too. Git leaves out the files of a commit by itself only when the packed history leads to it, and
    // a captured state has no parent.
    const revisions = `${commit}\n${have.map(id => `^${id}\n^${id}^{tree}\n`).join("")}`
    const { stdoutBytes, stdoutTruncated } = await this.git(["pack-objects", "--revs", "--thin", "--stdout", "--delta-base-offset", "-q"], { stdin: revisions, maxOutputBytes: maxBytes })
    return stdoutTruncated ? undefined : stdoutBytes
  }
  /** The tree of each commit, or undefined for an id that names no commit here. */
  async treesOf(commits: readonly string[]): Promise<(string | undefined)[]> {
    const answers = await this.git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      stdin: commits.map(id => COMMIT_ID.test(id) ? `${id}^{commit}\n${id}^{tree}\n` : "invalid\ninvalid\n").join(""),
    })
    const lines = answers.stdout.split("\n")
    return commits.map((_, index) => lines[index * 2]?.endsWith(" commit") && lines[index * 2 + 1]?.endsWith(" tree") ? lines[index * 2 + 1]?.split(" ")[0] : undefined)
  }

  /** Merges, for each pair, what `work` changed since `base` into `ours`. Git follows a file that one side renamed,
   *  and never moves a file because its directory was renamed. */
  async merge(ours: string, pairs: readonly { readonly base: string; readonly work: string }[]): Promise<Merge[]> {
    const answer = await this.git(["merge-tree", "--stdin"], { stdin: pairs.map(({ base, work }) => `${base} -- ${ours} ${work}\n`).join("") })
    return parseMerges(answer.stdoutBytes, pairs.length)
  }

  /** What changed from the first tree of each pair to the second. */
  async changes(pairs: readonly (readonly [from: string, to: string])[]): Promise<TreeChange[][]> {
    const answer = await this.git(["diff-tree", "--stdin", "-r", "-z", "--no-renames"], { stdin: pairs.map(([from, to]) => `${from} ${to}\n`).join("") })
    return parseTreeChanges(answer.stdoutBytes, pairs.length)
  }

  async sizes(ids: readonly string[]): Promise<Map<string, number>> {
    return this.measureObjects(ids, "%(objectsize)", Number)
  }

  /** Reads the requested Git measurements once per distinct object. */
  protected async measureObjects<T>(ids: readonly string[], format: string, parse: (row: string) => T): Promise<Map<string, T>> {
    const wanted = [...new Set(ids)]
    if (wanted.length === 0) return new Map()
    const { stdout } = await this.git(["cat-file", `--batch-check=${format}`], { stdin: wanted.map(id => `${id}\n`).join("") })
    const lines = stdout.split("\n")
    return new Map(wanted.map((id, index) => [id, parse(lines[index]!)])) // SAFETY: cat-file answers each id with one line in input order.
  }

  async blobs(ids: readonly string[]): Promise<Map<string, Buffer>> {
    const wanted = [...new Set(ids)]
    const found = new Map<string, Buffer>()
    if (wanted.length === 0) return found
    const { stdoutBytes } = await this.git(["cat-file", "--batch=%(objectsize)"], { stdin: wanted.map(id => `${id}\n`).join("") })
    const answer = Buffer.from(stdoutBytes.buffer, stdoutBytes.byteOffset, stdoutBytes.byteLength)
    let at = 0
    for (const id of wanted) {
      const start = answer.indexOf(10, at) + 1
      const end = start + Number(answer.toString("latin1", at, start - 1))
      if (!(end < answer.length)) throw new Error("Git did not answer every file content that it was asked for")
      found.set(id, answer.subarray(start, end))
      at = end + 1
    }
    return found
  }
}

/** Runs Git on a private Git directory. Only a caller that sets `maxOutputBytes` gets an answer that was cut there. */
export async function privateGit(run: OwnedCommandRunner, gitDir: string, workTree: string | undefined, args: readonly string[], options: OwnedCommandOptions = {}, accepted: readonly number[] = [0]): Promise<OwnedCommandResult> {
  const result = await run(["git", `--git-dir=${gitDir}`, ...(workTree === undefined ? [] : [`--work-tree=${workTree}`]), ...args], {
    timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_ANSWER_BYTES, cwd: gitDir, ...options,
    env: {
      ...cleanEnvironment(false), LC_ALL: "C",
      // Neither the person's settings nor the machine's reach a merge, such as a merge driver that runs a program.
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Flywheel", GIT_AUTHOR_EMAIL: "flywheel@localhost", GIT_COMMITTER_NAME: "Flywheel", GIT_COMMITTER_EMAIL: "flywheel@localhost",
      ...options.env,
    },
  })
  if (result.exitCode === null || !accepted.includes(result.exitCode) || (result.stdoutTruncated && options.maxOutputBytes === undefined)) {
    throw new Error(`git ${args[0]} ${result.timedOut ? "timed out" : `failed (exit ${result.exitCode ?? "none"})`}: ${firstLine(result.stderr)}`)
  }
  return result
}

/** An empty shallow file makes even a complete repository report a shallow history. */
export async function writeShallow(gitDir: string, boundary: string): Promise<void> {
  const path = join(gitDir, "shallow")
  if (boundary === "") await rm(path, { force: true })
  else await writeFile(path, boundary)
}

/** Makes a private Git directory for objects of `format`. */
export async function createGitDir(gitDir: string, format: string, run: OwnedCommandRunner): Promise<void> {
  // Built beside its place and renamed, so a stop halfway never leaves a directory that looks complete.
  const building = `${gitDir}.new`
  await rm(building, { recursive: true, force: true })
  await mkdir(building, { recursive: true })
  await privateGit(run, building, undefined, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, building])
  // Written in one step, because the first agents of a project wait for it. A later value of one name wins, as in Git.
  await appendFile(join(building, "config"), [
    "[core]", "bare = false", "autocrlf = false", "untrackedCache = true", "excludesFile = /dev/null", "attributesFile = /dev/null",
    // The shared publisher makes no links on Windows, so a link is a file with the target text there, on every reading too.
    ...(process.platform === "win32" ? ["symlinks = false"] : []),
    // A file added to a directory that the project renamed stays where the agent put it, instead of a conflict.
    "[merge]", "directoryRenames = false", "[gc]", "autoDetach = false", "",
  ].join("\n"))
  await mkdir(join(building, "info"), { recursive: true })
  await mkdir(join(building, "objects", "info"), { recursive: true })
  await writeFile(join(building, "info", "attributes"), EXACT_BYTES)
  await rename(building, gitDir)
}

/** A stop of the computer can leave Git's lock files behind, and Git then refuses every later write. The one owner of
 *  this directory runs no Git command when it calls this. */
export async function removeStaleLocks(gitDir: string): Promise<void> {
  const refs = join(gitDir, "refs")
  const locks = [
    ...(await readdir(gitDir)).filter(name => name.endsWith(".lock")).map(name => join(gitDir, name)),
    ...(await readdir(refs, { recursive: true })).filter(name => name.endsWith(".lock")).map(name => join(refs, name)),
  ]
  for (const lock of locks) await rm(lock, { force: true })
}

export function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 400) ?? ""
}

/** Parsers of the batch answers of Git's plumbing commands, which hold paths as exact names between NUL bytes. */

/** One entry of a Git tree: `100644` a file, `100755` an executable file, `120000` a link, `160000` a nested repository. */
export interface TreeEntry {
  readonly mode: string
  readonly id: string
}

export interface TreeChange {
  readonly path: string
  readonly before: TreeEntry | undefined
  readonly after: TreeEntry | undefined
}

/** Why two versions of a file did not merge. Only `same_lines` has conflict markers: a merge on the agent's machine
 *  leaves one whole version of any other file. */
type ConflictKind =
  /** Both sides changed the same lines, or added different text files of one name. */
  | "same_lines"
  /** Both sides changed a file that is not text. */
  | "binary"
  /** The project deleted the file, and the agent changed it. */
  | "deleted_in_project"
  /** The agent deleted the file, and the project changed it. */
  | "deleted_by_agent"
  /** The sides renamed files to or from one name in different ways. */
  | "renamed"
  /** The sides made a link, or a file and a directory, of one name. */
  | "different_kinds"

export interface MergeConflict {
  readonly path: string
  readonly kind: ConflictKind
}

export interface Merge {
  readonly tree: string
  readonly conflicts: readonly MergeConflict[]
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true })

/** The text of one field. A Git name can be any bytes, so in a field that is not UTF-8 each byte outside ASCII becomes
 *  a lone surrogate. Two names then never read as one, and `isWellFormed` tells such a name from every other. */
function decodeField(bytes: Uint8Array): string {
  return isUtf8(bytes) ? utf8.decode(bytes) : Array.from(bytes, byte => String.fromCharCode(byte < 0x80 ? byte : 0xdc00 + byte)).join("")
}

/** Reads NUL-terminated fields of one answer. */
class Fields {
  #at = 0
  constructor(readonly bytes: Uint8Array) {}

  get done(): boolean { return this.#at >= this.bytes.length }

  /** Whether the next field begins with this character. */
  startsWith(character: string): boolean { return this.bytes[this.#at] === character.charCodeAt(0) }

  next(terminator = 0): string {
    const end = this.bytes.indexOf(terminator, this.#at)
    if (end < 0) throw new Error("Git returned an incomplete answer")
    const field = decodeField(this.bytes.subarray(this.#at, end))
    this.#at = end + 1
    return field
  }

  /** The fields up to the next empty one, which ends a section. */
  section(): string[] {
    const fields: string[] = []
    for (let field = this.next(); field !== ""; field = this.next()) fields.push(field)
    return fields
  }
}

/** `git ls-files -z` and `git check-ignore -z` */
export function parseNames(answer: Uint8Array): string[] {
  const names: string[] = []
  const fields = new Fields(answer)
  while (!fields.done) names.push(fields.next())
  return names
}

/** `git ls-tree -r -z` */
export function parseTree(answer: Uint8Array): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>()
  const fields = new Fields(answer)
  while (!fields.done) {
    const row = fields.next()
    const tab = row.indexOf("\t")
    const [mode = "", , id = ""] = row.slice(0, tab).split(" ")
    entries.set(row.slice(tab + 1), { mode, id })
  }
  return entries
}

/** `git diff-tree --stdin -r -z` for `count` pairs of trees. A line that names the pair starts each answer. */
export function parseTreeChanges(answer: Uint8Array, count: number): TreeChange[][] {
  const answers: TreeChange[][] = []
  const fields = new Fields(answer)
  while (!fields.done) {
    fields.next(10)
    const changes: TreeChange[] = []
    while (!fields.done && fields.startsWith(":")) {
      const [beforeMode = "", afterMode = "", beforeId = "", afterId = ""] = fields.next().slice(1).split(" ")
      const entry = (mode: string, id: string): TreeEntry | undefined => mode === "000000" ? undefined : { mode, id }
      changes.push({ path: fields.next(), before: entry(beforeMode, beforeId), after: entry(afterMode, afterId) })
    }
    answers.push(changes)
  }
  if (answers.length !== count) throw new Error(`Git compared ${answers.length} of ${count} states`)
  return answers
}

/** `git merge-tree --stdin` for `count` merges: a status, the merged tree, and for a conflict the stages of each
 *  conflicted file, then its messages. */
function parseMerges(answer: Uint8Array, count: number): Merge[] {
  const merges: Merge[] = []
  const fields = new Fields(answer)
  while (!fields.done) {
    const clean = fields.next() === "1"
    const [tree = "", ...stages] = fields.section()
    merges.push({ tree, conflicts: clean ? [] : readConflicts(stages, fields) })
  }
  if (merges.length !== count) throw new Error(`Git merged ${merges.length} of ${count} states`)
  return merges
}

function readConflicts(stages: readonly string[], fields: Fields): MergeConflict[] {
  const files = new Map<string, Map<string, string>>()
  for (const row of stages) {
    const tab = row.indexOf("\t")
    const [mode = "", , stage = ""] = row.slice(0, tab).split(" ")
    const path = row.slice(tab + 1)
    files.set(path, (files.get(path) ?? new Map<string, string>()).set(stage, mode))
  }
  /** The conflict types that Git states for a path. Their short names are stable, and their sentences are not. */
  const stated = new Map<string, Set<string>>()
  /** A path that Git made up to hold both of a file and a directory, and the name that both have. */
  const madeUp = new Map<string, string>()
  while (!fields.startsWith("\0")) {
    const paths = Array.from({ length: Number(fields.next()) }, () => fields.next())
    const type = fields.next()
    fields.next()
    for (const path of paths) stated.set(path, (stated.get(path) ?? new Set()).add(type))
    const [placed, named] = paths
    if (type === "CONFLICT (file/directory)" && placed !== undefined && named !== undefined) madeUp.set(placed, named)
  }
  fields.next()
  const conflicts = [...files].map(([path, modes]): MergeConflict => ({ path: madeUp.get(path) ?? path, kind: conflictKind(modes, stated.get(path) ?? new Set()) }))
  return conflicts.length > 0 ? conflicts : [...stated.keys()].map(path => ({ path, kind: "different_kinds" }))
}

function conflictKind(modes: ReadonlyMap<string, string>, types: ReadonlySet<string>): ConflictKind {
  const [ours, theirs] = [modes.get("2"), modes.get("3")]
  if ([...types].some(type => type.includes("rename"))) return "renamed"
  if (types.has("CONFLICT (file/directory)")) return "different_kinds"
  if (ours === undefined) return "deleted_in_project"
  if (theirs === undefined) return "deleted_by_agent"
  if (!ours.startsWith("100") || !theirs.startsWith("100")) return "different_kinds"
  return types.has("CONFLICT (binary)") ? "binary" : "same_lines"
}
