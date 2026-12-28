import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { Schema } from "effect"
import { createOrderedLane } from "../../../../../infra/async/ordered-lane.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import { FLYWHEEL_DIR_NAME } from "../../../../../infra/platform/files/project-state-directory.js"
import { below } from "../../connection/machine-paths.js"
import { cleanEnvironment, createGitDir, firstLine, GIT_TIMEOUT_MS, writeShallow } from "../../landing/git-directory.js"
import { SETUP_SCRIPT } from "../../landing/project-files.js"
import type { Answer, Request } from "../../messages/messages.js"
import { MAX_CHANGED, type Leftover, type StartFiles } from "../../messages/work-values.js"
import { findLeftovers } from "./leftovers.js"
import { WorkRepository } from "./work-repository.js"

/** The largest pack of one capture. A message has room for it, and a landing takes no larger file. */
const MAX_PACK_BYTES = 100 * 1024 * 1024
const SETUP_TIMEOUT_MS = 30 * 60_000
/** The end of the output of a setup script that the agent reads. */
const SETUP_OUTPUT_BYTES = 16 * 1024

/** What a machine or its image remembers between two processes of the tool host. */
const PlacedSchema = Schema.fromJsonString(Schema.Struct({
  workTree: Schema.String,
  /** Ignore patterns for the files that the setup script made and that no rule of the project covers. They are no work of
   *  the agent, so they never land. */
  made: Schema.Array(Schema.String),
}))
type Placed = typeof PlacedSchema.Type

type Asked<Kind extends Request["kind"]> = Omit<Extract<Request, { kind: Kind }>, "kind">

type Objects = Uint8Array | Promise<Uint8Array> | { readonly directory: string } | undefined

/** The agent's files on this machine. Its steps run one at a time, because they share one Git index. */
export interface HostWork {
  /** Settles once the machine holds the files of its launch, before which no call may run. Rejects when it holds none. */
  ready(): Promise<void>
  /** Brings the machine to the captured directory. `objects`: the pack that it lacks, also one that is still on its way,
   *  or for an image the folder with the whole pack and its index. A setup script that fails is part of the answer, because the agent can work without what it
   *  installs, and can repair it. */
  start(files: StartFiles, objects: Objects): Promise<Answer<"start">>
  capture(request: Asked<"capture">): Promise<{ readonly answer: Answer<"capture">; readonly bytes?: Uint8Array }>
  merge(request: Asked<"merge">, pack: Uint8Array): Promise<Answer<"merge">>
  leftovers(): Promise<readonly Leftover[]>
  /** Prepares Git for the first start on a machine of the image, and answers the work tree that the image holds. */
  warm(): Promise<string>
  /** Runs the setup script of the image again, on a machine that tests the image. */
  repeatSetup(): Promise<Answer<"start">>
}

export interface HostWorkInput {
  /** The folder of the tool host, which holds its builds, its Git directory, and its own state. */
  readonly home: string
  readonly run: OwnedCommandRunner
  /** The PATH of the login shell, which the setup script extends. */
  readonly path: () => string | undefined
  /** The setup script ran, so the login shell can have another PATH. */
  readonly setupRan: () => Promise<void>
}

export function createHostWork({ home, run, path, setupRan }: HostWorkInput): HostWork {
  const store = join(home, "files.git")
  const placedFile = join(home, "placed.json")
  const lane = createOrderedLane()
  let started: Promise<unknown> | undefined
  let work: { base: string; readonly files: StartFiles; readonly repository: WorkRepository; readonly quiet: WorkRepository; readonly head: string } | undefined
  /** The commits that a landing can merge against, by tree: the state that the machine received last, and each capture
   *  since then. */
  const bases = new Map<string, string>()
  // The unchanged answer must still name omissions. A partial commit represents a different tree from the files on disk.
  let partial: { base: string; tree: string; commit: string; omitted: readonly string[] } | undefined

  /** Captures yield the processor to the agent's commands. */
  const runQuietly: OwnedCommandRunner = (command, options) => run(["nice", "-n", "19", ...command], options)

  const readPlaced = async (): Promise<Placed> => Schema.decodeUnknownSync(PlacedSchema)(await readFile(placedFile, "utf8"))

  const receive = async (repository: WorkRepository, commit: string): Promise<void> => {
    const [tree] = await repository.treesOf([commit])
    if (tree === undefined) throw new Error("The files of the project did not arrive whole")
    bases.set(tree, commit)
  }

  const open = () => {
    if (!work) throw new Error("The cloud machine has no files yet.")
    return work
  }

  async function bring(files: StartFiles, sent: Objects): Promise<Answer<"start">> {
    const objects = await sent
    const { commit, workTree, ignoreRules: { excludes, pathspecs } } = files
    const placed = existsSync(placedFile) ? await readPlaced() : undefined
    if (!placed) await createGitDir(store, files.format, run)
    // A pack against the image leaves out its history, even when the project has since fetched older commits.
    const boundary = join(store, "shallow")
    const previous = existsSync(boundary) ? await readFile(boundary, "utf8") : ""
    const shallow = [...new Set([previous, files.shallow].flatMap(text => text.split("\n")).filter(Boolean))].map(id => `${id}\n`).join("")
    await writeShallow(store, shallow)
    if (objects instanceof Uint8Array) await new WorkRepository(store, home, run, []).unpack(objects, "trusted")
    else if (objects) for (const name of await readdir(objects.directory)) if (name.startsWith("pack-")) await copyFile(join(objects.directory, name), join(store, "objects", "pack", name))
    if (placed && placed.workTree !== workTree) await moveWorkTree(new WorkRepository(store, placed.workTree, run, pathspecs), placed.workTree, workTree)

    const repository = new WorkRepository(store, workTree, run, pathspecs)
    const project = projectGit(run, workTree)
    if (!placed) {
      await mkdir(workTree, { recursive: true })
      await project(["init", "--quiet", `--object-format=${files.format}`])
      await writeFile(join(workTree, ".git", "objects", "info", "alternates"), `${join(store, "objects")}\n`)
    }
    const exclude = async (made: readonly string[]): Promise<void> => {
      const text = `${excludes}\n${made.join("\n")}\n`
      await Promise.all([join(store, "info"), join(workTree, ".git", "info")].map(async folder => {
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, "exclude"), text)
      }))
    }
    let made = placed?.made ?? []
    await exclude(made)
    await repository.checkOut(commit)
    const [index = "", base] = await repository.parentsOf(commit)
    const [head = ""] = await repository.parentsOf(index)
    await writeShallow(join(workTree, ".git"), shallow)
    await showProject(project, files, { index, head })

    let setupFailure: string | undefined
    if (files.runsSetup && existsSync(join(workTree, SETUP_SCRIPT))) {
      setupFailure = await runSetup(workTree)
      // What the script changed in the project's files is no work of the agent.
      await repository.checkOut(commit)
      made = [...made, ...(await repository.others("not-ignored")).map(ignorePattern)]
      await exclude(made)
      await project(["update-index", "-q", "--refresh"], [0, 1])
      await setupRan()
    }
    await writeFile(placedFile, JSON.stringify({ workTree, made } satisfies Placed))
    bases.clear()
    await receive(repository, commit)
    if (base !== undefined) await receive(repository, base)
    work = { base: base ?? commit, files, repository, quiet: new WorkRepository(store, workTree, runQuietly, pathspecs), head }
    return setupFailure === undefined ? {} : { setupFailure }
  }

  /** Runs the setup script, and answers the end of its output when it failed. */
  async function runSetup(workTree: string): Promise<string | undefined> {
    const PATH = path() ?? process.env.PATH
    const { exitCode, timedOut, stdout } = await run(["bash", "-c", `exec bash ${SETUP_SCRIPT} 2>&1`], {
      cwd: workTree, env: { ...process.env, PATH }, timeoutMs: SETUP_TIMEOUT_MS, maxOutputBytes: SETUP_OUTPUT_BYTES, outputRetention: "tail",
    })
    if (exitCode === 0 && !timedOut) return undefined
    return `${stdout.trimEnd()}\n${timedOut ? `${SETUP_SCRIPT} did not end within ${SETUP_TIMEOUT_MS / 60_000} minutes.` : `${SETUP_SCRIPT} ended with exit code ${exitCode ?? "none"}.`}`
  }

  return {
    async warm() {
      const { workTree } = await readPlaced()
      await new WorkRepository(store, workTree, run, []).refresh()
      return workTree
    },
    async repeatSetup() {
      const { workTree } = await readPlaced()
      const setupFailure = existsSync(join(workTree, SETUP_SCRIPT)) ? await runSetup(workTree) : undefined
      return setupFailure === undefined ? {} : { setupFailure }
    },
    ready: async () => { await (started ?? Promise.reject(new Error("The cloud machine has no files yet."))) },
    start(files, objects) {
      const bringing = lane.run(() => bring(files, objects))
      started = bringing
      return bringing
    },
    capture: ({ base, since, conflicts }) => lane.run(async () => {
      const active = open()
      if (![...bases.values()].includes(base)) return { answer: { kind: "other-base" } }
      active.base = base
      const { quiet } = active
      const { tree, unread, nested } = await quiet.take(base)
      const blocked = { unresolved: quiet.unresolved(conflicts), unread: unread.filter(name => !nested.has(name.replace(/\/$/, ""))) }
      if (partial?.tree === tree && partial.base === base && partial.commit === since && since !== base) {
        return { answer: { kind: "unchanged", omitted: partial.omitted, ...blocked } }
      }
      const commit = bases.get(tree) ?? await quiet.commit(tree)
      bases.set(tree, commit)
      if (commit === since) return { answer: { kind: "unchanged", ...blocked } }
      const changed = await quiet.changedFiles(base, tree, MAX_CHANGED)
      const bytes = await quiet.packWithin(MAX_PACK_BYTES, commit, [base])
      if (bytes) return { answer: { kind: "captured", commit, changed, ...blocked }, bytes }
      const smaller = await quiet.smallerPack(base, tree, MAX_PACK_BYTES)
      partial = { base, tree, commit: smaller.commit, omitted: smaller.omitted }
      return { answer: { kind: "captured", commit: smaller.commit, changed, omitted: smaller.omitted, ...blocked }, bytes: smaller.bytes }
    }),
    merge: ({ base, project }, pack) => lane.run(async () => {
      const active = open()
      const { repository } = active
      await repository.unpack(pack, "trusted")
      const conflicts = await repository.mergeProject(base, project)
      bases.clear()
      await receive(repository, project)
      active.base = project
      return { conflicts }
    }),
    leftovers: () => lane.run(async () => {
      const { files, repository, head, base } = open()
      const { tree, nested } = await repository.take(base)
      return findLeftovers({ run, workTree: files.workTree, head, entries: await repository.entries(tree), before: await repository.entries(files.commit), nested })
    }),
  }
}

type ProjectGit = (args: readonly string[], accepted?: readonly number[]) => Promise<OwnedCommandResult>

/** Runs Git on the agent's own repository. */
function projectGit(run: OwnedCommandRunner, workTree: string): ProjectGit {
  return async (args, accepted = [0]) => {
    const result = await run(["git", "-C", workTree, ...args], { env: { ...cleanEnvironment(false), LC_ALL: "C" }, timeoutMs: GIT_TIMEOUT_MS })
    if (result.exitCode === null || !accepted.includes(result.exitCode)) throw new Error(`git ${args[0]} failed (exit ${result.exitCode ?? "none"}): ${firstLine(result.stderr)}`)
    return result
  }
}

/** Makes the agent's repository look like the project's: its HEAD, its branch, and its index. */
async function showProject(git: ProjectGit, { branch, lineEndings }: StartFiles, { index, head }: { readonly index: string; readonly head: string }): Promise<void> {
  for (const name of ["core.autocrlf", "core.eol"] as const) {
    const value = lineEndings[name]
    // Exit 5 states that there was nothing to remove.
    await git(value === undefined ? ["config", "--unset-all", name] : ["config", name, value], [0, 5])
  }
  await git(["update-ref", "--no-deref", "HEAD", head])
  // The branch of the image can have the name of a folder that the new branch needs.
  const branches = (await git(["for-each-ref", "--format=%(refname)", "refs/heads"])).stdout.split("\n").filter(name => name !== "")
  for (const name of branches) await git(["update-ref", "-d", name])
  if (branch !== undefined) {
    await git(["update-ref", `refs/heads/${branch}`, head])
    await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`])
  }
  // A reset keeps what Git knows of each unchanged file, where reading only the tree makes it read every file again. It
  // writes no file, and unlike a merge it also replaces an entry whose file has other content.
  await git(["read-tree", "--reset", index])
  await git(["update-index", "-q", "--refresh"], [0, 1])
}

/** Moves the files of the image to the directory of an agent that works in another work tree of the project. What the setup
 *  script installed can hold its own absolute path, so each ignored entry stays reachable at the old path. */
async function moveWorkTree(repository: WorkRepository, from: string, to: string): Promise<void> {
  const installed = (await repository.others("ignored")).map(name => name.replace(/\/$/, "")).filter(name => name !== FLYWHEEL_DIR_NAME)
  // One path can be inside the other.
  const between = join(dirname(from), `.${basename(from)}.flywheel-moving`)
  await rename(from, between)
  await mkdir(dirname(to), { recursive: true })
  await rename(between, to)
  if (below(to, from, "linux")) return
  for (const name of installed) {
    await mkdir(dirname(join(from, name)), { recursive: true })
    await symlink(join(to, name), join(from, name))
  }
}

/** The pattern of an ignore file that names exactly this entry. */
const ignorePattern = (path: string): string => `/${path.replace(/[\\*?[\]!# ]/g, "\\$&")}`