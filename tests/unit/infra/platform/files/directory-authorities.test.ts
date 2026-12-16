import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { accountProjectDirectories, selectInteractiveStartupDirectories, selectStartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { errorMessage } from "../../../../../src/infra/diagnostics/error-message.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const temporaryRoot = () => temporary("flywheel-directory-authorities-")

describe("canonical repository identity", () => {
  test("accepts a .git file used by linked worktrees and submodules", () => {
    const root = temporaryRoot()
    writeFileSync(join(root, ".git"), "gitdir: ../common/worktrees/example\n")
    const nested = join(root, "src")
    mkdirSync(nested)

    expect(selectStartupDirectories({ cwd: nested, home: root, env: {} }).canonicalRepositoryRoot).toBe(realpathSync(root))
  })

  test("canonicalizes a symlinked repository before publication", () => {
    const parent = temporaryRoot()
    const root = join(parent, "repo")
    mkdirSync(join(root, ".git"), { recursive: true })
    const alias = join(parent, "alias")
    symlinkSync(root, alias, "dir")

    expect(selectStartupDirectories({ cwd: alias, home: parent, env: {} }).canonicalRepositoryRoot).toBe(realpathSync(root))
  })
})

describe("an account service project open", () => {
  test("discovers a new repository when reopening a project that had no Git identity", () => {
    const root = temporaryRoot()
    const project = join(root, "packages", "app")
    mkdirSync(project, { recursive: true })
    const selected = selectStartupDirectories({ cwd: project, home: root, env: {}, opensProject: true })
    expect(selected.canonicalRepositoryRoot).toBeUndefined()
    expect(accountProjectDirectories(selected, selected.projectRoot).canonicalRepositoryRoot).toBeUndefined()

    mkdirSync(join(root, ".git"))
    const opened = accountProjectDirectories(selected, project)
    expect(opened.executionCwd).toBe(project)
    expect(opened.canonicalRepositoryRoot).toBe(realpathSync(root))
  })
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
    expect(startup.canonicalRepositoryRoot).toBe(home)
    expect(startup.projectRoot).toBe(cwd)
    const selected = await selectInteractiveStartupDirectories({ cwd, home, env: {}, opensProject: true }, () => { throw new Error("no choice is asked") })
    expect(selected.projectRoot).toBe(cwd)
  })

  test("a run that opens a project at the account home refuses and says that any other folder starts one", async () => {
    const home = accountHome()
    const refusal = `Flywheel can't use your home folder (${home}) as a project, because its .flywheel folder holds your global settings. To start a new project, run flywheel in any other folder.`
    expect(() => selectStartupDirectories({ cwd: home, home, env: {}, opensProject: true })).toThrow(refusal)
    await expect(selectInteractiveStartupDirectories({ cwd: home, home, env: {}, opensProject: true }, async () => "git-root")).rejects.toThrow(refusal)
  })

  test("an exact selection, and a command that opens no project, keep the account home", () => {
    const home = accountHome()
    expect(selectStartupDirectories({ cwd: home, home, env: {}, opensProject: true, projectRootOption: home }).projectRoot).toBe(home)
    expect(selectStartupDirectories({ cwd: home, home, env: { FLYWHEEL_PROJECT_ROOT: home }, opensProject: true }).projectRoot).toBe(home)
    expect(selectStartupDirectories({ cwd: home, home, env: {} }).projectRoot).toBe(home)
  })
})
