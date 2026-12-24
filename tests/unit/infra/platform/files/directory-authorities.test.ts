import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { containingRepositoryRoot, selectInteractiveStartupDirectories, selectStartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { errorMessage } from "../../../../../src/infra/diagnostics/error-message.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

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
