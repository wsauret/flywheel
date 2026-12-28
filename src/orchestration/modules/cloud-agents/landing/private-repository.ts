import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync } from "node:fs"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { OwnedCommandOptions, OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { FLYWHEEL_DIR_NAME } from "../../../../infra/platform/files/project-state-directory.js"
import { gitExcludesFile } from "../../../agent-runtime/tools/bash/git/git-excludes-file.js"
import { parentPaths } from "../../../agent-runtime/tools/file-edits/project-changes.js"
import { cleanEnvironment, createGitDir, GIT_TIMEOUT_MS, GitDirectory, MAX_ANSWER_BYTES, firstLine, parseNames, privateGit, removeStaleLocks, writeShallow, type TreeChange, type TreeEntry, type UnreadEntries } from "./git-directory.js"

const log = Log.create({ service: "cloud-machine-landing" })

/** Reads of a directory whose files come and go, such as during a build, fail when Git loses one of them. */
const READ_ATTEMPTS = 3
/** Never part of a directory's files: Flywheel's own state, and the file that a publication writes beside its target. */
const NEVER_READ = [`${FLYWHEEL_DIR_NAME}/`, ".flywheel-edit.*"]
/** A project's own `.gitignore` can take an ignore rule back, but not a pathspec. */
const NEVER_READ_PATHSPECS = [`:(exclude,icase,glob)**/${FLYWHEEL_DIR_NAME}/**`, ":(exclude,glob)**/.flywheel-edit.*"]

/** What Git needs to leave out the same files elsewhere as in the directory. */
export interface IgnoreRules {
  /** The text of `info/exclude` in the other Git directory. It holds the person's global excludes, then the checkout's
   *  local ones, then Flywheel's, because a later rule wins in one file as the local file wins over the global one. */
  readonly excludes: string
  /** Pathspecs for `git add`, for what no `.gitignore` of the project may bring back. */
  readonly pathspecs: readonly string[]
}

/** The directory at one time: a commit of its files in the private Git directory, and each file's mode and object. */
export interface DirectoryState extends UnreadEntries {
  readonly commit: string
  readonly tree: string
  readonly entries: ReadonlyMap<string, TreeEntry>
  /** The paths in the project's own index, on the disk or not. No ignore rule applies to them. */
  readonly tracked: ReadonlySet<string>
  /** Maps the names that the directory's file system cannot tell apart to one. */
  readonly fold: (path: string) => string
}

/** What the project's repository says of the work tree. */
interface ProjectRepository {
  readonly format: string
  readonly objects: string
  /** The checkout's own exclude file. */
  readonly infoExclude: string
  readonly head: string
  /** Absent for a detached HEAD. */
  readonly branch: string | undefined
  /** The commits at which a shallow history ends, as Git's own file lists them. Empty for a whole history. */
  readonly shallow: string
}

/** What a checkout says of itself beside its files, for a machine to look the same. */
export interface CheckoutFacts extends Pick<ProjectRepository, "format" | "head" | "shallow"> {
  readonly branch?: string
  /** The settings by which Git converts line endings here, which decide what `git status` calls changed. */
  readonly lineEndings: { readonly [name: string]: string }
}

/** Work that cannot land, for a cause that a person or an agent can act on. */
export class UnlandableWork extends Error {
  constructor(message: string, readonly files: readonly string[] = []) { super(message) }
}

/** The private Git directory of one work tree. It borrows the project's objects and has its own index, refs, and
 *  objects, so the project's own never change (ARCH-TOOLS-097). One owner uses it, one step at a time. */
export class PrivateRepository extends GitDirectory {
  readonly #project: ProjectRepository | Error

  private constructor(
    gitDir: string,
    root: string,
    run: OwnedCommandRunner,
    project: ProjectRepository | Error,
    /** Whether the directory gets the executable mark and links as such. */
    readonly keeps: { readonly executable: boolean; readonly links: boolean },
  ) {
    super(gitDir, root, run)
    this.#project = project
  }

  /** Opens the private Git directory of the work tree at `root`, a canonical path. A work tree that is gone, or that is
   *  not the top of a Git work tree with a commit, is `unavailable`, and what is kept for its agents still opens. Without
   *  a private Git directory to open, such a work tree throws `UnlandableWork`, and any other gets one. */
  static async open(gitDir: string, root: string, run: OwnedCommandRunner): Promise<PrivateRepository> {
    const readSettings = (): Promise<OwnedCommandResult> => privateGit(run, gitDir, undefined, ["config", "--type=bool", "--get-regexp", "^core\\.(filemode|symlinks)$"], {}, [0, 1])
    const isMade = existsSync(join(gitDir, "HEAD"))
    if (isMade) await removeStaleLocks(gitDir)
    const [project, known] = await Promise.all([
      readProject(root, run).catch((error: unknown) => error instanceof Error ? error : new Error(String(error))),
      isMade ? readSettings() : undefined,
    ])
    if (!isMade) {
      if (project instanceof Error) throw project
      await createGitDir(gitDir, project.format, run)
    }
    if (!(project instanceof Error)) {
      await writeFile(join(gitDir, "objects", "info", "alternates"), `${project.objects}\n`)
      // Without it, Git looks here for commits that a shallow project never had.
      await writeShallow(gitDir, project.shallow)
    }
    const settings = known ?? await readSettings()
    return new PrivateRepository(gitDir, root, run, project, { executable: !/^core\.filemode false$/m.test(settings.stdout), links: !/^core\.symlinks false$/m.test(settings.stdout) })
  }

  /** Why the work tree can be neither read nor changed, or undefined when it can. */
  get unavailable(): Error | undefined {
    return this.#project instanceof Error ? this.#project : undefined
  }

  /** Takes in what `joined` keeps for agents that this directory does not know, and removes it. It is the private Git
   *  directory of the same work tree that came with a second store of the project, so it borrowed the project's objects by
   *  another path. A cut one is taken in again. */
  async takeIn(joined: string): Promise<void> {
    if (this.#project instanceof Error) throw this.#project
    const head = join(joined, "HEAD")
    if (existsSync(head)) await this.#takeRefs(joined)
    // Its end can be cut too, and a directory without this file holds nothing any more.
    await rm(head, { force: true })
    await rm(joined, { recursive: true, force: true, maxRetries: 3 })
  }

  async #takeRefs(joined: string): Promise<void> {
    if (this.#project instanceof Error) throw this.#project
    await removeStaleLocks(joined)
    await writeFile(join(joined, "objects", "info", "alternates"), `${this.#project.objects}\n`)
    await writeShallow(joined, this.#project.shallow)
    const own = await this.#agentRefs(this.gitDir)
    const agents = new Set(own.map(({ agent }) => agent))
    const held = new Map(own.map(({ ref, commit }) => [ref, commit]))
    // A cut one left refs here that are the same, whose copies can still be missing.
    const refs = (await this.#agentRefs(joined)).filter(({ agent, ref, commit }) => !agents.has(agent) || held.get(ref) === commit)
    if (refs.length > 0) {
      await this.git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--stdin", joined], { stdin: refs.map(({ ref }) => `${ref}:${ref}\n`).join("") })
      // A fetch leaves out what the project holds, and copies that were kept hold that too.
      if ((await readdir(join(joined, "objects", "pack"))).some(name => name.endsWith(KEPT))) await this.keep(refs.map(({ commit }) => commit))
    }
  }

  async #agentRefs(gitDir: string): Promise<{ readonly ref: string; readonly agent: string; readonly commit: string }[]> {
    const { stdout } = await privateGit(this.run, gitDir, undefined, ["for-each-ref", "--format=%(objectname) %(refname)", REFS])
    return stdout.split("\n").filter(row => row !== "").map(row => {
      const [commit = "", ref = ""] = row.split(" ")
      return { ref, commit, agent: ref.slice(REFS.length).split("/")[0] ?? "" }
    })
  }

  /** The ignore rules that apply to the directory beside its own `.gitignore` files. */
  async ignoreRules(): Promise<IgnoreRules> {
    if (this.#project instanceof Error) throw this.#project
    const global = await gitExcludesFile((command, options) => this.run(command, { ...options, env: cleanEnvironment(true) }), this.root)
    const rules = await Promise.all([resolve(this.root, global), this.#project.infoExclude].map(file => readFile(file, "utf8").catch(() => "")))
    return { excludes: [...rules, ...NEVER_READ, ""].join("\n"), pathspecs: NEVER_READ_PATHSPECS }
  }

  /** Reads the directory as it is now: each file that Git does not ignore, and each ignored one that the project tracks.
   *  A file is its exact bytes. */
  async read(): Promise<DirectoryState> {
    if (this.unavailable) throw this.unavailable
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#readOnce()
      } catch (error) {
        if (attempt === READ_ATTEMPTS) throw error
        // A new index stores again what the project held and has since pruned.
        if (attempt === READ_ATTEMPTS - 1) await rm(join(this.gitDir, "index"), { force: true })
      }
    }
  }

  async #readOnce(): Promise<DirectoryState> {
    const rules = await this.ignoreRules()
    await writeFile(join(this.gitDir, "info", "exclude"), rules.excludes)
    const failed = await this.addFiles(rules.pathspecs)
    const ignored = ["--ignored", "--exclude-standard"]
    const [tracked, trackedIgnored, held] = await Promise.all([
      this.#projectFiles([]),
      this.#projectFiles([...ignored, "--", ".", ...rules.pathspecs]),
      this.atRoot(["ls-files", "-z", "--cached", ...ignored]).then(({ stdoutBytes }) => parseNames(stdoutBytes)),
    ])
    const kept = new Set(trackedIgnored.filter(path => lstatSync(join(this.root, path), { throwIfNoEntry: false })))
    await this.#dropFromIndex(held.filter(path => !kept.has(path)))
    if (kept.size > 0) await this.atRoot(["add", "--force", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], { stdin: [...kept].map(path => `:(literal)${path}\0`).join("") }, [0, 1])
    const state = await this.#commitIndex()
    await this.#requireObjects([...state.entries.values()].flatMap(({ mode, id }) => mode === "160000" ? [] : [id]))
    return {
      ...state, ...failed, tracked: new Set(tracked),
      fold: holdsOneCase(this.root) ? path => path.normalize("NFC").toLowerCase() : path => path,
    }
  }

  /** The paths in the project's own index. */
  async #projectFiles(args: readonly string[]): Promise<string[]> {
    return parseNames(await this.#listProject(args))
  }

  async #listProject(args: readonly string[]): Promise<Uint8Array> {
    const listed = await this.run(["git", "--no-optional-locks", "-C", this.root, "ls-files", "-z", "--cached", ...args], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_ANSWER_BYTES })
    if (listed.exitCode !== 0) throw new Error(`Git could not list the files that the project tracks (exit ${listed.exitCode}): ${firstLine(listed.stderr)}`)
    return listed.stdoutBytes
  }

  async #dropFromIndex(paths: readonly string[]): Promise<void> {
    if (paths.length > 0) await this.atRoot(["update-index", "--force-remove", "-z", "--stdin"], { stdin: paths.map(path => `${path}\0`).join("") })
  }

  /** Git trusts its index, so it commits a file whose object the project pruned without a word. */
  async #requireObjects(ids: readonly string[]): Promise<void> {
    const { stdout } = await this.git(["cat-file", "--batch-check=", "--buffer"], { stdin: ids.map(id => `${id}\n`).join("") })
    if (stdout.includes(" missing\n")) throw new Error("The project no longer holds an object of its own files")
  }

  async #commitIndex(): Promise<Pick<DirectoryState, "commit" | "tree" | "entries">> {
    const tree = await this.writeTree()
    const [commit, entries] = await Promise.all([this.commitTree(tree), this.entries(tree)])
    return { commit, tree, entries }
  }

  /** A commit of the project's index, whose parent is the project's HEAD. An entry that waits for a merge counts as the
   *  checkout's own version, because a tree holds one version. It uses no index of this directory, so it can run beside
   *  `read`. */
  async staged(): Promise<{ readonly commit: string; readonly submodules: readonly string[] }> {
    if (this.#project instanceof Error) throw this.#project
    // Each byte of a name stays as it is, because a name can be any bytes.
    const rows = Buffer.from(await this.#listProject(["--stage"])).toString("latin1").split("\0")
    // An uninitialized submodule has an entry only in the project's index, not in the files on disk.
    const submodules = new Set(rows.filter(row => row.startsWith("160000 ")).map(row => Buffer.from(row.slice(row.indexOf("\t") + 1), "latin1").toString("utf8")))
    const index = join(this.gitDir, "project-index")
    const env = { GIT_INDEX_FILE: index }
    await rm(index, { force: true })
    try {
      await this.git(["update-index", "-z", "--index-info"], {
        env, stdinBytes: Buffer.from(rows.flatMap(row => /^\d+ [0-9a-f]+ [02]\t/.test(row) ? [`${row.replace(/ \d\t/, "\t")}\0`] : []).join(""), "latin1"),
      })
      return { commit: await this.commitTree(await this.line(["write-tree"], { env }), this.#project.head), submodules: [...submodules] }
    } finally {
      await rm(index, { force: true })
    }
  }

  /** What a machine needs to become this directory: a commit of the state's files without `withheld`, whose parent is
   *  the commit of the project's index. */
  async snapshot(state: DirectoryState, withheld: readonly string[], staged: string): Promise<string> {
    return await this.commitTree(await this.#treeWithout(state, withheld), staged)
  }

  /** Puts `changes`, which were published into the directory, into the index. It takes the entries as they are in the
   *  work, because a file system can fail to keep a mark, a link, or the case of a name, which a later reading would
   *  take for a change of the project. When this throws, the next reading starts from a new index. */
  async index(changes: readonly TreeChange[]): Promise<void> {
    if (changes.length === 0) return
    // A deletion goes first, because an entry and a directory of one name cannot both be in the index.
    const ordered = changes.toSorted((left, right) => Number(left.after !== undefined) - Number(right.after !== undefined))
    const rows = ordered.map(({ path, before, after }) => after ? `${after.mode} ${after.id}\t${path}\0` : `0 ${"0".repeat(before?.id.length ?? 0)}\t${path}\0`)
    try {
      await this.atRoot(["update-index", "-z", "--index-info"], { stdin: rows.join("") })
    } catch (error) {
      await rm(join(this.gitDir, "index"), { force: true })
      throw error
    }
  }

  /** The state after `changes`, which the index already holds. A file that a changed ignore rule now covers leaves the
   *  state, as it would leave a new reading. */
  async advance(state: DirectoryState, changes: readonly TreeChange[]): Promise<DirectoryState> {
    if (changes.length === 0) return state
    const next = await this.#commitIndex()
    if (!changes.some(({ path }) => ruledDirectory(path) !== undefined)) return { ...state, ...next }
    const ignored = await this.ignored([...next.entries.keys()].filter(path => !state.tracked.has(path)), next.entries)
    if (ignored.size === 0) return { ...state, ...next }
    await this.#dropFromIndex([...ignored])
    return { ...state, ...await this.#commitIndex() }
  }

  async #treeWithout(state: DirectoryState, paths: readonly string[]): Promise<string> {
    if (paths.length === 0) return state.tree
    await this.#dropFromIndex(paths)
    const tree = await this.writeTree()
    // The index stays the one of the state, which the next step advances.
    await this.atRoot(["read-tree", "-m", state.tree])
    return tree
  }

  /** A commit of `tree` on the index and the HEAD that `start` has, whose second parent is `base`. */
  async continuation(tree: string, start: string, base: string): Promise<string> {
    return this.commitTree(tree, `${start}^`, base)
  }

  /** What a checkout says of itself beside its files. */
  async facts(): Promise<CheckoutFacts> {
    if (this.#project instanceof Error) throw this.#project
    const { branch, format, head, shallow } = this.#project
    const settings = await this.run(["git", "-C", this.root, "config", "-z", "--get-regexp", "^core\\.(autocrlf|eol)$"], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS })
    // A later value of one name wins, as in Git.
    const lineEndings = Object.fromEntries(settings.stdout.split("\0").filter(row => row !== "").map(row => [row.slice(0, row.indexOf("\n")), row.slice(row.indexOf("\n") + 1)]))
    return { format, head, shallow, lineEndings, ...(branch === undefined ? {} : { branch }) }
  }

  /** Writes the objects of `commit` with their index as `pack-<name>.pack` and `.idx` into `directory`, and answers the
   *  name. No pack of a whole project is ever in memory. */
  async packInto(directory: string, commit: string): Promise<string> {
    return this.line(["pack-objects", "--revs", "--delta-base-offset", "-q", join(directory, "pack")], { stdin: `${commit}\n` })
  }

  /** Those of `paths` that the ignore rules cover in `entries`, whose own `.gitignore` files count, not the ones on the
   *  disk. The rules are laid out alone, because Git refuses to judge a path below a link that the disk holds. */
  async ignored(paths: readonly string[], entries: ReadonlyMap<string, TreeEntry>): Promise<Set<string>> {
    if (paths.length === 0) return new Set()
    const names = new Set(paths.flatMap(path => ["", ...parentPaths(path)].map(directory => directory === "" ? ".gitignore" : `${directory}/.gitignore`)))
    const files = [...names].flatMap(name => {
      const entry = entries.get(name)
      return entry?.mode.startsWith("100") ? [{ name, id: entry.id }] : []
    })
    const contents = await this.blobs(files.map(({ id }) => id))
    const rules = join(this.gitDir, `rules-${randomUUID()}`)
    try {
      await mkdir(rules)
      for (const { name, id } of files) {
        await mkdir(dirname(join(rules, name)), { recursive: true })
        await writeFile(join(rules, name), contents.get(id) ?? "")
      }
      return new Set(parseNames((await this.#checkIgnore(rules, paths)).stdoutBytes))
    } finally {
      await rm(rules, { recursive: true, force: true })
    }
  }

  /** Whether Git ignores the entry that the directory holds at `path`, which has no link above it. */
  async ignoresOnDisk(path: string): Promise<boolean> {
    return (await this.#checkIgnore(this.root, [path])).exitCode === 0
  }

  #checkIgnore(workTree: string, paths: readonly string[]): Promise<OwnedCommandResult> {
    return privateGit(this.run, this.gitDir, workTree, ["check-ignore", "--no-index", "--stdin", "-z"], { cwd: workTree, stdin: paths.map(path => `${path}\0`).join("") }, [0, 1])
  }

  /** Points each ref of an agent at a commit, or removes it, all or none. A ref keeps its commit, with every object that
   *  the project did not hold itself, for as long as it stands. What the project held is only borrowed (`keep`). */
  async setRefs(refs: readonly { readonly agent: string; readonly name: AgentRef; readonly commit: string | undefined }[]): Promise<void> {
    await this.updateRefs(refs.map(({ agent, name, commit }) => ({ ref: refName(agent, name), commit })))
  }

  /** Stores every object of the commits here, so that they stay whole when the project's repository drops objects that
   *  no ref of its own needs any more. The first copy holds all files of the directory, which takes seconds on a large
   *  one, and a later copy only what the others lack. `releaseAgent` lets go of the copies. */
  async keep(commits: readonly string[]): Promise<void> {
    const pack = join(this.gitDir, "objects", "pack", "pack")
    // Only the files of the commits. A base can have the whole history of the project behind it.
    const objects = await this.git(["rev-list", "--objects", "--no-walk=unsorted", ...commits])
    const name = await this.line(["pack-objects", "--honor-pack-keep", "--non-empty", "--window=0", "-q", pack], { stdinBytes: objects.stdoutBytes })
    // Without this mark, Git's own cleanup drops each object that the project holds at that time.
    if (name !== "") await writeFile(`${pack}-${name}${KEPT}`, "")
  }

  /** The object id that Git gives to these bytes as a file. */
  blobId(bytes: Uint8Array, like: string): string {
    return blobId(bytes, like)
  }
}

/** The object id that Git gives to these bytes as a file, in the hash that made the id `like`. */
export const blobId = (bytes: Uint8Array, like: string): string =>
  createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")

/** `base`: the state that an agent last received. `work`: its captured files, until they land. `state`: the directory's
 *  files that its last conflict was stated against, which become its base when it takes them. */
export type AgentRef = "base" | "work" | "state"

const REFS = "refs/flywheel/"
const refName = (agent: string, name: AgentRef): string => `${REFS}${agent}/${name}`

/** The suffix of the file that tells Git to leave the pack of the same name as it is. */
const KEPT = ".keep"

/** The directory whose ignore rules the file at `path` states, or undefined for any other file. */
export function ruledDirectory(path: string): string | undefined {
  return path === ".gitignore" ? "" : path.endsWith("/.gitignore") ? path.slice(0, -"/.gitignore".length) : undefined
}

const BRANCHES = "refs/heads/"

/** Whether the file system of `root` reads names that differ only by case as one. Every work tree has a `.git`. */
function holdsOneCase(root: string): boolean {
  const [stated, other] = [".git", ".GIT"].map(name => lstatSync(join(root, name), { throwIfNoEntry: false }))
  return stated !== undefined && stated.ino === other?.ino
}

async function readProject(root: string, run: OwnedCommandRunner): Promise<ProjectRepository> {
  // The option for the full name also changes how Git prints what follows it, so it comes last.
  const answer = await run(["git", "--no-optional-locks", "-C", root, "rev-parse", "--path-format=absolute", "--show-object-format", "--git-path", "objects", "--git-path", "info/exclude", "--git-path", "shallow", "--show-cdup", "HEAD^{commit}", "--symbolic-full-name", "HEAD"], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS })
  const [format, objects, infoExclude, shallow, toTop, head, name] = answer.stdout.split("\n")
  if (answer.exitCode !== 0 || !format || !objects || !infoExclude || !shallow || toTop !== "" || !head) throw new UnlandableWork(`${root} is not the top directory of a Git work tree that has a commit`)
  return { format, objects, infoExclude, head, shallow: await readFile(shallow, "utf8").catch(() => ""), branch: name?.startsWith(BRANCHES) ? name.slice(BRANCHES.length) : undefined }
}

/** Removes the refs of an agent, which releases what they kept. Removes the whole private Git directory when its work
 *  tree is gone and no other agent keeps anything in it. */
export async function releaseAgent(gitDir: string, root: string, agent: string, run: OwnedCommandRunner): Promise<void> {
  if (!existsSync(join(gitDir, "HEAD"))) return
  const git = (args: readonly string[], options?: OwnedCommandOptions) => privateGit(run, gitDir, undefined, args, options)
  await removeStaleLocks(gitDir)
  await git(["update-ref", "--stdin"], { stdin: (["base", "work", "state"] as const).map(name => `delete ${refName(agent, name)}\n`).join("") })
  if (!existsSync(root) && (await git(["for-each-ref", "--count=1"])).stdout === "") {
    await rm(gitDir, { recursive: true, force: true, maxRetries: 3 })
    return
  }
  // The kept copies share objects, so they go together, when no agent has work left that did not land.
  const packs = join(gitDir, "objects", "pack")
  const copies = (await git(["for-each-ref", "--count=1", "refs/flywheel/*/work"])).stdout === "" ? (await readdir(packs)).filter(name => name.endsWith(KEPT)) : []
  for (const mark of copies) await rm(join(packs, mark), { force: true })
  // On its own, Git cleans up only when many loose objects gathered. It removes no unused object younger than two weeks,
  // except one that the project holds too, which is most of a copy.
  await git(["gc", ...(copies.length > 0 ? [] : ["--auto"]), "--quiet"]).catch((error: unknown) => log.warn("the private Git directory could not be cleaned up", { error: errorMessage(error) }))
}
