import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { once } from "node:events"

import { Log } from "../../../../src/infra/diagnostics/log"
import { canonicalDirectory } from "../../../../src/infra/platform/files/directory-authorities"
import { listProject, projectLastAttachedAt } from "../../../../src/infra/projects/project-listing"
import { changeProject, ensureProjectsDir, entryName, openProject, ProjectFolderGoneError, projectLookup, projectOfFolder, projectsDir, recordChanges, recordedProject, recordedProjects, type ProjectId, type RecordedProject } from "../../../../src/infra/projects/project-records"
import { removeForAnother, temporaryDirectories } from "../../../helpers/directories"

const temporaryDirectory = temporaryDirectories()

function machine() {
  const top = canonicalDirectory(temporaryDirectory("flywheel-project-records-"), "test directory")
  const userDataRoot = join(top, "home", ".flywheel")
  const folder = (name: string): string => {
    const root = join(top, name)
    fs.mkdirSync(root, { recursive: true })
    return root
  }
  /** A folder that Git made, without starting Git. */
  const clone = (name: string, origin: string): string => {
    const root = folder(name)
    fs.mkdirSync(join(root, ".git"))
    fs.writeFileSync(join(root, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`)
    return root
  }
  return {
    top, userDataRoot, folder, clone,
    open: (root: string) => openProject(userDataRoot, root),
    find: (root: string) => projectOfFolder(userDataRoot, root)?.id,
    record: (id: ProjectId) => recordedProject(userDataRoot, id),
    ids: () => recordedProjects(userDataRoot).map(({ id }) => id),
  }
}

/** Every path below a directory with what its files hold. */
function contents(directory: string): readonly string[] {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name) + (entry.isFile() ? `\0${fs.readFileSync(join(entry.parentPath, entry.name), "utf8")}` : ""))
    .toSorted()
}

const HTTPS = "https://git.example.com/acme/api.git"
const SSH = "git@git.example.com:acme/api"

describe("the entry of a project", () => {
  it("names the folder, is whole and owner only, and the next open changes nothing", () => {
    const { userDataRoot, folder, open } = machine()
    const root = folder("my api")

    const project = open(root)

    expect(project.id).toMatch(/^my-api-[0-9a-f]{8}$/)
    expect(project).toMatchObject({ root, label: "my api", address: { name: root } })
    expect(project.lastAttachedAt).toBeUndefined()
    expect(fs.readdirSync(projectsDir(userDataRoot)).toSorted()).toEqual([".changes", ".folders", ".started-new", project.id])
    const before = contents(userDataRoot)
    expect(open(root)).toEqual(project)
    expect(contents(userDataRoot)).toEqual(before)
    if (process.platform !== "win32") {
      expect(fs.statSync(join(projectsDir(userDataRoot), project.id)).mode & 0o777).toBe(0o700)
      expect(fs.statSync(join(projectsDir(userDataRoot), project.id, "project.json")).mode & 0o777).toBe(0o600)
      expect(fs.statSync(join(projectsDir(userDataRoot), ".changes")).mode & 0o777).toBe(0o600)
    }
  })

  it("is one when two processes open a new project at the same moment", () => {
    const { userDataRoot, folder, open, record, ids } = machine()
    const root = folder("api")
    ensureProjectsDir(userDataRoot)
    const rename = fs.renameSync
    let other: RecordedProject | undefined
    // The other process makes the entry after this one found none.
    using _racing = spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      other = openProject(userDataRoot, root)
      rename(from, to)
    })
    // A scanner on Windows can hold the folder that lost.
    using remove = spyOn(fs, "rmSync")
    for (let refusal = 0; refusal < 3; refusal += 1) remove.mockImplementationOnce(() => { throw Object.assign(new Error("held"), { code: "EBUSY" }) })

    const project = open(root)

    expect(other).toEqual(project)
    expect(record(project.id)).toEqual(project)
    expect(ids()).toEqual([project.id])
    expect(fs.readdirSync(projectsDir(userDataRoot)).toSorted()).toEqual([".changes", ".folders", ".started-new", project.id])
  })

  it("is made on Windows also when another program holds its new folder for a moment", () => {
    const { userDataRoot, folder, open, record, ids } = machine()
    ensureProjectsDir(userDataRoot)
    const rename = fs.renameSync
    let refusals = 3
    using _held = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (refusals > 0) {
        refusals -= 1
        // No reader finds a part of the entry meanwhile.
        expect(ids()).toEqual([])
        throw Object.assign(new Error("held"), { code: "EPERM" })
      }
      rename(from, to)
    })

    const project = open(folder("api"))

    expect(refusals).toBe(0)
    expect(record(project.id)).toEqual(project)
    expect(fs.readdirSync(projectsDir(userDataRoot)).toSorted()).toEqual([".changes", ".folders", ".started-new", project.id])
  })

  it("is made by an open alone: no read creates anything, and neither does an open of a folder that is gone", () => {
    const { top, folder, find, ids, open } = machine()
    const root = folder("api")
    const before = contents(top)

    expect(find(root)).toBeUndefined()
    expect(ids()).toEqual([])
    expect(() => open(join(top, "gone"))).toThrow(ProjectFolderGoneError)

    expect(contents(top)).toEqual(before)
  })

  it("costs one record for a known project, also a renamed one, whatever the number of projects", () => {
    const { top, folder, open, userDataRoot, find } = machine()
    const root = folder("api")
    const { id } = open(root)
    for (let index = 0; index < 20; index += 1) open(folder(`other-${index}`))
    using reads = spyOn(fs, "readFileSync")

    const record = join(projectsDir(userDataRoot), id, "project.json")
    const read = () => reads.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith(projectsDir(userDataRoot)))

    openProject(userDataRoot, root)
    expect(read()).toEqual([record])

    const renamed = join(top, "backend")
    fs.renameSync(root, renamed)
    reads.mockClear()
    expect(find(renamed)).toBe(id)
    expect(read().filter((path) => path.endsWith("project.json") && fs.existsSync(path))).toEqual([record])
  })

  it("stays as it is when this release cannot read it, and the log says so once", () => {
    const { userDataRoot, folder, open, record, ids } = machine()
    const root = folder("api")
    const { id } = open(root)
    const file = join(projectsDir(userDataRoot), id, "project.json")
    const newer = JSON.stringify({ version: 2, somethingNew: true })
    fs.writeFileSync(file, newer)
    using warn = spyOn(Log.create({ service: "project-records" }), "warn")

    expect(record(id)).toBeUndefined()
    expect(ids()).toEqual([])
    const next = open(root)

    expect(next.id).toBe(entryName(`${id}-1`))
    expect(fs.readFileSync(file, "utf8")).toBe(newer)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("is named by each change of its record, and a reader that lost its place is told every entry", async () => {
    const { userDataRoot, folder, open } = machine()
    const imported = open(folder("api"))
    const first = imported.id
    const second = open(folder("web")).id
    const changes = recordChanges(userDataRoot)
    expect(await changes()).toEqual([])

    // Machine transfer registers a project directly, without an account service.
    listProject(userDataRoot, imported, "dev", 5)
    expect(recordedProject(userDataRoot, first)?.colorSlot).toBe(0)
    expect(projectLastAttachedAt(userDataRoot, imported, "dev")).toBe(5)
    expect(projectLastAttachedAt(userDataRoot, imported, "installed")).toBeUndefined()
    expect(await changes()).toEqual([first])
    changeProject(userDataRoot, first, (project) => project)
    expect(await changes()).toEqual([])

    // The write that finds the names grown too long empties them.
    fs.appendFileSync(join(projectsDir(userDataRoot), ".changes"), `${second}\n`.repeat(10_000))
    const late = recordChanges(userDataRoot)
    changeProject(userDataRoot, second, (project) => ({ ...project, lastAttachedAt: 5 }))
    expect(fs.statSync(join(projectsDir(userDataRoot), ".changes")).size).toBe(0)
    expect((await late()).toSorted()).toEqual([first, second].toSorted())
    expect(await late()).toEqual([])
  })

  it("keeps a manual color change made while another process renames the project", async () => {
    const { userDataRoot, folder, open, record } = machine()
    const { id } = open(folder("api"))
    const start = new Int32Array(new SharedArrayBuffer(4))
    const peer = new Worker(new URL("../fixtures/project-color-peer.ts", import.meta.url), {
      workerData: { root: userDataRoot, id, start: start.buffer },
    })
    try {
      expect(await once(peer, "message")).toEqual(["editing"])
      const saved = once(peer, "message")
      Atomics.store(start, 0, 1)
      Atomics.notify(start, 0)
      changeProject(userDataRoot, id, (project) => ({ ...project, colorSlot: 7 }))
      expect(await saved).toEqual(["saved"])
      expect(record(id)).toMatchObject({ colorSlot: 7, label: "Renamed" })
    } finally {
      await peer.terminate()
    }
  })

  it("stays readable on Windows while another program holds the record", () => {
    const { userDataRoot, folder, open, record } = machine()
    const { id } = open(folder("api"))
    const file = join(projectsDir(userDataRoot), id, "project.json")
    const platform = process.platform
    const rename = fs.renameSync
    let refusals = 5
    using _held = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      expect(from).not.toBe(file)
      if (refusals > 0) {
        refusals -= 1
        throw Object.assign(new Error("held"), { code: "EPERM" })
      }
      rename(from, to)
    })
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true })
      changeProject(userDataRoot, id, (project) => ({ ...project, lastAttachedAt: 5 }))
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true })
    }
    expect(refusals).toBe(0)
    expect(record(id)?.lastAttachedAt).toBe(5)
  })
})

describe("which project a folder is", () => {
  it("finds a renamed and a moved folder, which keep their entry, their address, and a name that a person gave", () => {
    const { top, folder, open, userDataRoot, find, record } = machine()
    const first = open(folder("api"))
    const second = open(folder("web"))
    changeProject(userDataRoot, second.id, (project) => ({ ...project, label: "Shop" }))
    fs.renameSync(first.root, join(top, "backend"))
    fs.mkdirSync(join(top, "work"))
    fs.renameSync(second.root, join(top, "work", "web"))

    expect(find(join(top, "backend"))).toBe(first.id)
    expect(open(join(top, "backend"))).toEqual({ ...first, root: join(top, "backend"), label: "backend" })
    const lookup = projectLookup(userDataRoot)
    const moved = join(top, "work", "web")
    expect(lookup.projectAt(moved)?.id).toBe(second.id)
    changeProject(userDataRoot, second.id, (project) => ({ ...project, colorSlot: 7 }))
    expect(openProject(userDataRoot, moved, lookup)).toEqual({ ...second, root: moved, label: "Shop", colorSlot: 7 })
    expect(record(second.id)?.colorSlot).toBe(7)
    expect(record(first.id)?.root).toBe(join(top, "backend"))
  })

  it("finds two folders that swapped their names, also before the second one opens", () => {
    const { top, folder, open, record, find } = machine()
    const first = open(folder("api"))
    const second = open(folder("web"))
    fs.renameSync(first.root, join(top, "aside"))
    fs.renameSync(second.root, first.root)
    fs.renameSync(join(top, "aside"), second.root)

    expect(open(first.root).id).toBe(second.id)
    expect(record(first.id)?.displaced).toBeTrue()
    expect(find(second.root)).toBe(first.id)
    expect(open(second.root).id).toBe(first.id)
    expect(record(first.id)).toEqual({ ...first, root: second.root, label: "web" })
    expect(record(second.id)).toEqual({ ...second, root: first.root, label: "api" })
  })

  it("makes a new project of a copy, and of a copy that took the path of the first folder", () => {
    const { top, clone, open, find } = machine()
    const first = open(clone("api", HTTPS))
    fs.cpSync(first.root, join(top, "copy"), { recursive: true })
    const copy = open(join(top, "copy"))

    expect(copy.id).not.toBe(first.id)
    expect(copy.address.port).not.toBe(first.address.port)
    expect(find(first.root)).toBe(first.id)

    fs.renameSync(first.root, join(top, "old"))
    fs.cpSync(join(top, "old"), first.root, { recursive: true })
    const replacement = open(first.root)
    expect([first.id, copy.id]).not.toContain(replacement.id)
    // The first folder has the entry's first name, and the address that this path gave.
    expect(replacement.id).toBe(entryName(`${first.id}-1`))
    expect(replacement.address.name).toBe(replacement.id)
    expect(find(join(top, "old"))).toBe(first.id)
  })

  it("makes a new project of a linked worktree, which its record says", () => {
    const { top, clone, open } = machine()
    const main = open(clone("api", HTTPS))
    const gitDir = join(main.root, ".git", "worktrees", "feature")
    fs.mkdirSync(gitDir, { recursive: true })
    fs.writeFileSync(join(gitDir, "commondir"), "../..\n")
    const root = join(top, "api-feature")
    fs.mkdirSync(root)
    fs.writeFileSync(join(root, ".git"), `gitdir: ${gitDir}\n`)

    const worktree = open(root)

    expect(worktree.id).not.toBe(main.id)
    expect(worktree.folder.linked).toBeTrue()
    expect(main.folder.linked).toBeUndefined()
    expect(worktree.folder.origin).toBe(main.folder.origin)
  })

  it("makes a new project of a second clone at a new path", () => {
    const { clone, open, record } = machine()
    const first = open(clone("api", HTTPS))
    const second = open(clone("api-2", SSH))
    expect(second.id).not.toBe(first.id)
    expect(record(first.id)).toEqual(first)
  })

  it("makes a new project of a second clone at the old path while the old folder stands beside it", () => {
    const { top, clone, open, find, record } = machine()
    const first = open(clone("api", HTTPS))
    fs.renameSync(first.root, join(top, "api-old"))
    const second = open(clone("api", HTTPS))

    expect(second.id).not.toBe(first.id)
    expect(record(first.id)?.displaced).toBeTrue()
    expect(find(join(top, "api-old"))).toBe(first.id)
    expect(open(join(top, "api-old")).displaced).toBeUndefined()
  })

  it("gives a path back to its first project once the one that took it is gone", () => {
    const { top, folder, open, record } = machine()
    const first = open(folder("api"))
    folder("aside")
    fs.renameSync(first.root, join(top, "aside", "api"))
    const second = open(folder("api"))
    expect(record(first.id)?.displaced).toBeTrue()
    fs.rmSync(second.root, { recursive: true })
    fs.renameSync(join(top, "aside", "api"), first.root)

    expect(open(first.root)).toEqual(first)
    expect(record(second.id)?.displaced).toBeTrue()
  })

  it("keeps the project of a clone that was removed and cloned again, by either address of the repository", () => {
    const { clone, open } = machine()
    const first = open(clone("api", HTTPS))
    removeForAnother(first.root)
    const again = open(clone("api", SSH))

    expect(again.id).toBe(first.id)
    expect(again.folder.number + again.folder.birth).not.toBe(first.folder.number + first.folder.birth)
    expect(again.address).toEqual(first.address)
  })

  it.each([
    ["another repository", (made: ReturnType<typeof machine>) => made.clone("api", "https://git.example.com/acme/web.git")],
    ["a folder without a repository", (made: ReturnType<typeof machine>) => made.folder("api")],
    ["another place of the same checkout", (made: ReturnType<typeof machine>) => {
      made.clone(".", HTTPS)
      return made.folder("api")
    }],
  ])("makes a new project of %s at a known path", (_what, replace) => {
    const made = machine()
    const first = made.open(made.clone("api", HTTPS))
    removeForAnother(first.root)
    const second = made.open(replace(made))

    expect(second.id).toBe(entryName(`${first.id}-1`))
    expect(made.record(first.id)?.displaced).toBeTrue()
    expect(made.find(first.root)).toBe(second.id)
  })

  it("recognizes no folder at another path by a birth time of 0, and still knows one that did not move", () => {
    const { top, folder, clone, open, find } = machine()
    const stat = fs.statSync
    // Such a file system gives the number of a removed folder to the next one.
    const reused = join(top, "reused")
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: statSync's overloads state their result by their options, which one scripted function cannot state
    using _noBirth = spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stats = stat(path, options)
      if (stats !== undefined && "birthtimeNs" in stats) Object.assign(stats, { birthtimeNs: 0n, ...(path === reused ? { ino: 7n } : {}) })
      return stats
    }) as typeof fs.statSync)
    const first = open(folder("api"))
    expect(first.folder.birth).toBe("0")
    expect(open(first.root).id).toBe(first.id)

    fs.renameSync(first.root, join(top, "renamed"))

    expect(find(join(top, "renamed"))).toBeUndefined()
    expect(open(join(top, "renamed")).id).not.toBe(first.id)

    const removed = open(clone("reused", HTTPS))
    expect(open(reused).id).toBe(removed.id)
    fs.rmSync(reused, { recursive: true })
    expect(open(clone("reused", "https://git.example.com/acme/web.git")).id).not.toBe(removed.id)
  })

  it("keeps the first path of a folder that two paths reach", () => {
    const { top, folder, open } = machine()
    const first = open(folder("api"))
    // A bind mount answers the same number and birth time at both paths, as this link does here.
    fs.symlinkSync(first.root, join(top, "mounted"), "junction")

    expect(open(join(top, "mounted"))).toEqual(first)
  })
})
