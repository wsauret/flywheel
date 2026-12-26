import { existsSync, lstatSync, readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import { GitDirectory, parseNames, type MergeConflict, type TreeEntry, type UnreadEntries } from "../../landing/git-directory.js"

/** A command of the agent can change a file while Git reads or writes the files, and Git then gives up. */
const ATTEMPTS = 3
/** The names of the two sides, which Git writes beside the conflict markers. */
const PROJECT = "project"
const YOURS = "yours"
const MARKERS = new RegExp(`^(?:<{7} ${PROJECT}|>{7} ${YOURS})(?::.*)?\\r?$`, "m")
/** The suffix of the note beside a file whose conflict cannot have markers. The conflict is open while the note exists. */
const NOTE = ".flywheel-conflict"

/** The agent's files at one time. */
interface TakenFiles extends UnreadEntries {
  readonly tree: string
}

/** The Git directory of Flywheel's own that holds the files of a cloud machine. The agent's repository borrows its objects,
 *  so nothing that the agent does to that repository loses a captured file, and nothing here changes what the agent sees of
 *  its index, branches, or stashes (ARCH-TOOLS-097). */
export class WorkRepository extends GitDirectory {
  /** `pathspecs`: what no `.gitignore` of the project may bring back. */
  constructor(gitDir: string, root: string, run: OwnedCommandRunner, readonly pathspecs: readonly string[]) {
    super(gitDir, root, run)
  }

  /** Brings the files to those of `commit`. A file that already is as the commit has it is not touched, so its time stays,
   *  and Git and build tools do not read it again. */
  async checkOut(commit: string): Promise<void> {
    await this.refresh()
    await this.atRoot(["read-tree", "--reset", "-u", commit])
  }

  /** Compares each file whose times or place on the disk changed by its content, as after a copy of the disk. Git would
   *  otherwise write such a file again at the next checkout. */
  async refresh(): Promise<void> {
    // Exit 1 states that some files have other content.
    await this.atRoot(["update-index", "-q", "--refresh"], {}, [0, 1])
  }

  /** The files and folders here that belong to no checked out file, a folder by its name with a slash. */
  async others(kind: "ignored" | "not-ignored"): Promise<string[]> {
    return parseNames((await this.atRoot(["ls-files", "-z", "--others", ...(kind === "ignored" ? ["--ignored"] : []), "--exclude-standard", "--directory"])).stdoutBytes)
  }

  /** The files as they are now. */
  async take(base: string): Promise<TakenFiles> {
    for (let attempt = 1; ; attempt++) {
      try {
        // Ignore rules apply to new files, not to those of the base. Include a base file that a prior capture dropped
        // so that Git also sees it when the agent has since put it back.
        const ignored = await this.atRoot(["ls-files", "-z", "--cached", "--ignored", "--exclude-standard", `--with-tree=${base}`])
        if (ignored.stdoutBytes.length > 0) await this.restoreIndex(base, ignored.stdoutBytes)
        const unread = await this.addFiles(this.pathspecs)
        return { ...unread, tree: await this.writeTree() }
      } catch (error) {
        if (attempt === ATTEMPTS) throw error
      }
    }
  }

  commit(tree: string): Promise<string> { return this.commitTree(tree) }

  /** The first `most` files of `tree` that differ from the commit `base`. */
  async changedFiles(base: string, tree: string, most: number): Promise<string[]> {
    const [from = base] = await this.treesOf([base])
    const [changes = []] = await this.changes([[from, tree]])
    return changes.slice(0, most).map(({ path }) => path.toWellFormed())
  }

  /** The commits before `commit`: the parent first, then the state that its landings merge against, when it has one. */
  async parentsOf(commit: string): Promise<string[]> {
    return (await this.line(["rev-list", "--parents", "--no-walk", commit])).split(" ").slice(1)
  }

  /** A capture that fits in one message after the whole pack was too large. Omit the largest files first, but use their
   *  compressed sizes to estimate how many of the smaller ones fit. */
  async smallerPack(base: string, tree: string, maxBytes: number) {
    const [from = base] = await this.treesOf([base])
    const [changes = []] = await this.changes([[from, tree]])
    const ids = changes.flatMap(({ after }) => after && after.mode !== "160000" ? [after.id] : [])
    const sizes = await this.measureObjects(ids, "%(objectsize) %(objectsize:disk)", row => {
      const [bytes, disk] = row.split(" ")
      return { bytes: Number(bytes), disk: Number(disk) }
    })
    const size = (entry: TreeEntry | undefined) => entry ? sizes.get(entry.id)?.bytes ?? 0 : 0
    const largestFirst = changes.toSorted((a, b) => size(b.after) - size(a.after))
    // A pack holds a blob only once, and not at all if the base has it. Its tree entry also holds the binary object id.
    const needed = new Set((await this.line(["rev-list", "--objects", "--no-object-names", tree, `^${from}`])).split("\n"))
    let omitCount = largestFirst.length
    const includeSmallest = (budget: number) => {
      let room = budget
      while (omitCount > 1) {
        const entry = largestFirst[omitCount - 1]?.after
        if (entry && needed.has(entry.id)) {
          room -= (sizes.get(entry.id)?.disk ?? 0) + entry.id.length / 2
          if (room < 0) break
          needed.delete(entry.id)
        }
        omitCount--
      }
    }
    const pack = async () => {
      const omitted = largestFirst.slice(0, omitCount).map(({ path }) => path)
      const commit = await this.commitWithoutChanges(tree, base, omitted)
      const bytes = await this.packWithin(maxBytes, commit, [base])
      return bytes && { commit, bytes, omitted }
    }

    includeSmallest(maxBytes)
    const first = omitCount > 0 && await pack()
    if (first) {
      // Deltas between similar files can leave room for more. Try once without assuming the next files compress as well.
      includeSmallest(maxBytes - first.bytes.byteLength)
      if (omitCount === first.omitted.length) return first
      return await pack() ?? first
    }
    // Tree overhead can also make the estimate too small.
    for (let more = 1; omitCount < largestFirst.length; more *= 2) {
      omitCount = Math.min(largestFirst.length, omitCount + more)
      const smaller = await pack()
      if (smaller) return smaller
    }
    throw new Error("Even a capture without any changed file is too large to send")
  }

  /** Merges what the project changed since `base` into the files, and answers the files that the agent must resolve. Lines
   *  that both sides changed stand between conflict markers. A conflict of any other kind leaves one whole version and a
   *  note beside it that says where the other version is. */
  async mergeProject(base: string, project: string): Promise<string[]> {
    for (let attempt = 1; ; attempt++) {
      const { tree } = await this.take(base)
      await this.updateRefs([{ ref: `refs/heads/${PROJECT}`, commit: project }, { ref: `refs/heads/${YOURS}`, commit: await this.commitTree(tree) }])
      const [merged] = await this.merge(PROJECT, [{ base, work: YOURS }])
      if (!merged) throw new Error("Git merged nothing")
      try {
        await this.atRoot(["read-tree", "-m", "-u", tree, merged.tree])
      } catch (error) {
        if (attempt === ATTEMPTS) throw error
        continue
      }
      await this.#writeNotes(merged.conflicts, project, tree)
      return [...new Set(merged.conflicts.map(({ path }) => path))]
    }
  }

  /** Those of `conflicts` that still have a marker or a note. */
  unresolved(conflicts: readonly string[]): string[] {
    return conflicts.filter(path => existsSync(join(this.root, `${path}${NOTE}`)) || this.#hasMarkers(path))
  }

  #hasMarkers(path: string): boolean {
    const file = join(this.root, path)
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true && MARKERS.test(readFileSync(file, "latin1"))
  }

  async #writeNotes(conflicts: readonly MergeConflict[], project: string, yours: string): Promise<void> {
    const open = conflicts.filter(({ path }) => !this.#hasMarkers(path))
    if (open.length === 0) return
    const [theirs, own] = await Promise.all([this.entries(project), this.entries(yours)])
    for (const conflict of open) {
      const note = join(this.root, `${conflict.path}${NOTE}`)
      await mkdir(dirname(note), { recursive: true })
      await writeFile(note, conflictNote(conflict, theirs.get(conflict.path), own.get(conflict.path)))
    }
  }
}

function conflictNote({ path, kind }: MergeConflict, project: TreeEntry | undefined, yours: TreeEntry | undefined): string {
  const version = (whose: string, entry: TreeEntry | undefined): string => entry ? `${whose} version: git cat-file -p ${entry.id}\n` : ""
  const versions = version("The project's", project) + version("Your", yours)
  const what = (): string => {
    switch (kind) {
      case "deleted_in_project": return "The project deleted this file, and you changed it. The file here is your version. Keep it, or delete it as the project did."
      case "deleted_by_agent": return "You deleted this file, and the project changed it. The file here is the project's version. Keep it, or delete it again."
      case "binary": return "You and the project both changed this file, and it is not text. The file here is the project's version. Keep it, or put your version or a new one in its place."
      case "same_lines": case "renamed": case "different_kinds": return `You and the project renamed this file, or made different kinds of entry with this name. Git put ~${PROJECT} or ~${YOURS} after a name that both sides need. Leave the entries here that the project should have.`
    }
  }
  return `Conflict: ${path}\n${what()}\n${versions}Then delete this note, ${path}${NOTE}. Your work cannot land while it exists.\n`
}