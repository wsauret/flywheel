import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { containingRepositoryRoot } from "../../../../src/infra/platform/files/directory-authorities.js"
import { entryName, openProject } from "../../../../src/infra/projects/project-records.js"
import { selectInteractiveStartupProject, selectStartupDirectories, selectStartupProject } from "../../../../src/infra/projects/startup-selection.js"
import { errorMessage } from "../../../../src/infra/diagnostics/error-message.js"
import { removeForAnother, temporaryDirectories } from "../../../helpers/directories.js"

const temporary = temporaryDirectories()
const temporaryRoot = () => temporary("flywheel-directory-authorities-")

test("a repository reached through a symlink is named by its canonical root", () => {
  const parent = temporaryRoot()
  const root = join(parent, "repo")
  mkdirSync(join(root, ".git"), { recursive: true })
  const alias = join(parent, "alias")
  symlinkSync(root, alias, "dir")

  expect(containingRepositoryRoot(alias)).toBe(realpathSync(root))
})

describe("an unusable exact selection", () => {
  test("names a missing directory once, without the system error behind it", () => {
    const root = temporaryRoot()
    const missing = join(root, "no-such")
    let refusal: unknown
    try { selectStartupDirectories({ cwd: root, home: root, env: {}, projectRootOption: missing }) } catch (error) { refusal = error }
    expect(errorMessage(refusal)).toBe(`project directory does not exist: ${missing}`)
  })

  test("names a file that is not a directory", () => {
    const root = temporaryRoot()
    const file = join(root, "file")
    writeFileSync(file, "")
    expect(() => selectStartupDirectories({ cwd: root, home: root, env: {}, projectRootOption: file })).toThrow(`project directory is not a directory: ${file}`)
  })
})

// The account home's .flywheel is the account data root (ARCH-DIRECTORIES-002), so a
// project there mixes its state and logs into the account's.
describe("the account home is never an implicit project", () => {
  function accountHome(): string {
    const home = temporaryRoot()
    mkdirSync(join(home, ".flywheel"))
    mkdirSync(join(home, ".git"))
    mkdirSync(join(home, "notes"))
    return realpathSync(home)
  }

  test("a launch under a home that is a repository selects the starting directory, without a choice", async () => {
    const home = accountHome()
    const cwd = join(home, "notes")
    const startup = selectStartupDirectories({ cwd, home, env: {}, opensProject: true })
    expect(startup.projectRoot).toBe(cwd)
    const selected = await selectInteractiveStartupProject({ cwd, home, env: {}, opensProject: true }, () => { throw new Error("no choice is asked") })
    expect(selected.directories.projectRoot).toBe(cwd)
  })

  test("a run that opens a project at the account home refuses and says that any other folder starts one", async () => {
    const home = accountHome()
    const refusal = `Flywheel can't use your home folder (${home}) as a project, because its .flywheel folder holds your global settings. To start a new project, run flywheel in any other folder.`
    expect(() => selectStartupDirectories({ cwd: home, home, env: {}, opensProject: true })).toThrow(refusal)
    await expect(selectInteractiveStartupProject({ cwd: home, home, env: {}, opensProject: true }, async () => "git-root")).rejects.toThrow(refusal)
  })

  test("an exact selection, and a command that opens no project, keep the account home", () => {
    const home = accountHome()
    expect(selectStartupDirectories({ cwd: home, home, env: {}, opensProject: true, projectRootOption: home }).projectRoot).toBe(home)
    expect(selectStartupDirectories({ cwd: home, home, env: { FLYWHEEL_PROJECT_ROOT: home }, opensProject: true }).projectRoot).toBe(home)
    expect(selectStartupDirectories({ cwd: home, home, env: {} }).projectRoot).toBe(home)
  })
})

describe("a launch in a folder that this machine knows as a project", () => {
  /** A repository with the account home beside it. */
  function machine() {
    const top = realpathSync(temporaryRoot())
    const home = join(top, "home")
    const repo = join(top, "repo")
    const folder = (...names: string[]): string => {
      const path = join(repo, ...names)
      mkdirSync(path, { recursive: true })
      return path
    }
    mkdirSync(home)
    folder(".git")
    return {
      top, repo, folder,
      open: (root: string) => openProject(join(home, ".flywheel"), root),
      /** What a terminal does: it opens the project that it selected with the records that the selection read. */
      start: (cwd: string) => {
        const { directories, projects } = selectStartupProject({ cwd, home, env: {}, opensProject: true })
        return openProject(directories.userDataRoot, directories.projectRoot, projects)
      },
      select: (cwd: string) => selectStartupDirectories({ cwd, home, env: {}, opensProject: true }).projectRoot,
      /** The answer of a launch that can ask, which here chooses the starting directory. */
      ask: async (cwd: string) => (await selectInteractiveStartupProject({ cwd, home, env: {}, opensProject: true }, async () => "starting-directory")).directories.projectRoot,
    }
  }

  test("finds the nearest one below the repository's top without a state folder, also after a rename", () => {
    const { repo, folder, open, select } = machine()
    open(repo)
    const app = folder("packages", "app")
    open(app)
    expect(select(folder("packages", "app", "src"))).toBe(app)
    expect(select(folder("packages", "other"))).toBe(repo)

    const alone = machine()
    alone.open(alone.folder("app"))
    renameSync(join(alone.repo, "app"), join(alone.repo, "server"))
    expect(alone.select(alone.folder("server", "src"))).toBe(join(alone.repo, "server"))
  })

  test("finds a renamed project whose data is in its entry before a known project above it", () => {
    const { repo, folder, open, select } = machine()
    open(repo)
    mkdirSync(join(repo, ".flywheel"))
    open(folder("app"))
    renameSync(join(repo, "app"), join(repo, "server"))
    expect(select(folder("server", "src"))).toBe(join(repo, "server"))
    expect(select(folder("other"))).toBe(repo)
  })

  test("asks in a folder that took the path of a known one", async () => {
    const { repo, folder, open, ask } = machine()
    open(folder("app"))
    removeForAnother(join(repo, "app"))
    const src = folder("app", "src")
    expect(await ask(src)).toBe(src)
  })

  test.each([2, 40])("reads the record of the project alone below its root, also after a rename, and one more for a path that two projects had, with %d others", (others) => {
    const { top, repo, folder, open, select, start } = machine()
    const sub = folder("packages", "app", "src")
    const { id } = open(repo)
    for (let index = 0; index < others; index += 1) {
      const other = join(top, `other-${index}`)
      mkdirSync(other)
      open(other)
    }
    using reads = spyOn(fs, "readFileSync")
    const recordsReadBy = (run: () => void): number => {
      reads.mockClear()
      run()
      return reads.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith("project.json") && existsSync(path)).length
    }
    mkdirSync(join(repo, ".flywheel"))
    expect(recordsReadBy(() => { start(sub) })).toBe(1)
    rmSync(join(repo, ".flywheel"), { recursive: true })
    expect(recordsReadBy(() => { expect(start(sub).root).toBe(repo) })).toBe(1)

    // A renamed project has an entry that its path does not name.
    const app = folder("app")
    open(app)
    renameSync(app, join(repo, "server"))
    open(join(repo, "server"))
    expect(recordsReadBy(() => { expect(start(folder("server", "src")).root).toBe(join(repo, "server")) })).toBe(1)

    // The first project moved away, so the next one at the path has the second name of the path.
    renameSync(repo, join(top, "moved"))
    mkdirSync(join(sub), { recursive: true })
    mkdirSync(join(repo, ".git"))
    const next = open(repo)
    expect(next.id).toBe(entryName(`${id}-1`))
    expect(recordsReadBy(() => { open(repo) })).toBe(2)
    expect(recordsReadBy(() => { expect(select(sub)).toBe(repo) })).toBe(2)
  })
})
