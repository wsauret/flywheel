import { constants, existsSync } from "node:fs"
import { copyFile, lstat, mkdir, readdir, rename, rm } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { createKeyedLanes } from "../../../../infra/async/ordered-lane.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { isProcessAlive } from "../../../../infra/platform/process-liveness.js"
import { Git, output } from "./git-run.js"

/** The objects that one session reviews and that no commit holds: its edited files, and the trees that hold them.
 *
 *  Git never removes them, and each edit of a file adds a whole copy. So a repository that grew too much is retired: the
 *  next comparison makes a new one, and the old one is removed when nothing reads it any more. Only this process uses it. */
export class PrivateRepository {
  #holders = 0
  #retired = false
  #written = 0
  /** The size and time of each file as it was last written here. */
  readonly #files = new Map<string, string>()
  #kept: { readonly tree: string } | undefined
  readonly #lane = createKeyedLanes()

  constructor(readonly root: string) {}

  get retired() { return this.#retired || !existsSync(join(this.root, "HEAD")) }

  hold() { this.#holders++ }

  async release() {
    this.#holders--
    if (this.#retired && this.#holders === 0) await remove(this.root)
  }

  /** The next comparison makes a new repository. */
  retire() { this.#retired = true }

  /** Counts what a comparison adds when it reads `paths`. A repository can always hold twice the files that are edited
   *  now, because a new one starts with a copy of them. */
  async count(paths: readonly string[]) {
    let edited = 0
    for (let at = 0; at < paths.length; at += STATS_AT_ONCE) {
      const batch = paths.slice(at, at + STATS_AT_ONCE)
      for (const [index, found] of (await Promise.all(batch.map(path => lstat(path, { bigint: true }).catch(() => undefined)))).entries()) {
        const path = batch[index]
        if (!found || path === undefined) continue
        const size = Number(found.size) + OBJECT_BYTES
        edited += size
        const version = `${found.size} ${found.mtimeNs}`
        if (this.#files.get(path) === version) continue
        this.#files.set(path, version)
        this.#written += size
      }
    }
    this.#written += TREES_BYTES
    if (this.#written > Math.max(WRITTEN_MAX_BYTES, 2 * edited)) this.retire()
  }

  /** Fills the disposable index file `index` with `tree`. The index of the last tree is kept as a file, because a copy
   *  costs less than a Git process. That file is replaced as a whole and never changed. */
  async readTree(git: Git, index: string, tree: string) {
    const held = this.#kept
    const kept = join(this.root, "kept-index")
    // The same object afterwards proves that no comparison replaced the file during the copy.
    if (held?.tree === tree && await copyFile(kept, index, constants.COPYFILE_FICLONE).then(() => this.#kept === held, () => false)) return
    await output(git, ["read-tree", tree])
    const next = `${index}.kept`
    await copyFile(index, next, constants.COPYFILE_FICLONE)
    await this.#lane.run("kept", async () => {
      this.#kept = undefined
      await rename(next, kept)
      this.#kept = { tree }
    })
  }
}

const STATS_AT_ONCE = 64
const WRITTEN_MAX_BYTES = 64 * 1024 * 1024
/** The least that a file takes on disk. */
const OBJECT_BYTES = 4096
/** About what the trees of one comparison take. */
const TREES_BYTES = 64 * 1024

/** The repository of each home folder that the next comparison uses. */
const current = new Map<string, PrivateRepository>()
/** The home folders that this process used, and so cleaned of what earlier processes left. */
const cleaned = new Set<string>()
const lanes = createKeyedLanes()

/** A removal that fails leaves the files to the eviction of scratch files. */
const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)

/** The objects of finished reviews, which every process can add to, because an object never changes. */
const reviewedObjects = (home: string) => join(home, "reviewed")

async function removeAbandoned(home: string) {
  for (const name of await readdir(home)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1])
    // This process has no repository here yet, so one with its number is from an earlier process.
    if (name === "reviewed" || (pid !== process.pid && isProcessAlive(pid))) continue
    await remove(join(home, name))
  }
}

/** Variables for Git in the repository `root`. */
const privateEnv = (root: string) => ({
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-config"), GIT_DIR: root,
})

/** The repository of `home` for one comparison. The caller releases it once. Scratch eviction removes it at any time, so
 *  only one that still stands skips Git. */
export function holdPrivateRepository(command: OwnedCommandRunner, home: string, format: "sha1" | "sha256", signal: AbortSignal): Promise<PrivateRepository> {
  return lanes.run(home, async () => {
    let repository = current.get(home)
    if (!repository || repository.retired) {
      if (repository) {
        repository.hold()
        repository.retire()
        await repository.release()
      }
      if (!cleaned.has(home)) await removeAbandoned(home)
      cleaned.add(home)
      const root = join(home, `${process.pid}-${crypto.randomUUID()}`)
      await mkdir(root)
      await mkdir(reviewedObjects(home), { recursive: true })
      try {
        await output(new Git(root, command, signal, privateEnv(root)), ["init", "-q", "--bare", "--template=", `--object-format=${format}`])
      } catch (error) {
        await remove(root)
        throw error
      }
      repository = new PrivateRepository(root)
      current.set(home, repository)
    }
    repository.hold()
    return repository
  })
}

/** The environments of Git for one comparison, which has its own index file. */
export function environmentsOf(home: string, root: string, index: string, commonDir: string) {
  /** Sees no object but those of the private repository. */
  const own = { ...privateEnv(root), GIT_INDEX_FILE: index }
  const alternates = [join(commonDir, "objects"), reviewedObjects(home)].map(path => JSON.stringify(path)).join(delimiter)
  return {
    own,
    /** Also reads the project's objects and those of finished reviews. */
    all: { ...own, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates },
    /** Writes the objects of finished reviews. */
    reviewed: { ...own, GIT_OBJECT_DIRECTORY: reviewedObjects(home) },
    /** Where Git names a pack of the objects of finished reviews, without its hash. */
    reviewedPacks: join(reviewedObjects(home), "pack", "pack"),
  }
}
