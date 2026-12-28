import { describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path, { join, relative, resolve } from "node:path"

import { containingRepositoryRoot, resolveExecutionDirectoryInput } from "../../../../src/infra/platform/files/directory-authorities.js"
import { selectInteractiveStartupProject, selectStartupDirectories, type StartupDirectoryFallbackCandidate } from "../../../../src/infra/projects/startup-selection.js"
import { rootCliAction } from "../../../../src/cli/root-args.js"
import { temporaryDirectories, projectFolders } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

function tempDir(): string {
  return realpathSync(temporaryDirectory("flywheel-startup-dirs-"))
}

function repository(): string {
  const root = tempDir()
  mkdirSync(join(root, ".git"))
  return root
}

// A selected account home is canonicalized, so a fixture states one that is
// already canonical for the running platform: a POSIX literal resolves onto the
// current drive on Windows and would never equal itself.
const REDIRECTED_HOME = resolve("/home/redirected")
const SOME_HOME = resolve("/home/someone")

describe("the repository that contains a directory", () => {
  test("absolute, relative and nested paths resolve to the nearest repository root", () => {
    const root = repository()
    const inner = join(root, "packages", "cli")
    const nested = join(inner, "src")
    mkdirSync(nested, { recursive: true })

    expect(containingRepositoryRoot(nested)).toBe(root)
    expect(containingRepositoryRoot(root)).toBe(root)
    expect(containingRepositoryRoot(relative(process.cwd(), root))).toBe(root)

    mkdirSync(join(inner, ".git"))
    expect(containingRepositoryRoot(nested)).toBe(inner)
  })

  test("a `.git` file marks the root, so a worktree or submodule resolves like a repository", () => {
    const root = tempDir()
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/one\n")
    const nested = join(root, "src")
    mkdirSync(nested)

    expect(containingRepositoryRoot(nested)).toBe(root)
  })

  test("a directory with no repository above it has none", () => {
    const nested = join(tempDir(), "a", "b")
    mkdirSync(nested, { recursive: true })

    expect(containingRepositoryRoot(nested)).toBeUndefined()
  })
})

describe("execution directory overrides", () => {
  test("resolves ordinary and fully qualified Windows paths without ambient drive state", () => {
    expect(resolveExecutionDirectoryInput("D:\\parent", "child", path, "win32")).toBe("D:\\parent\\child")
    expect(resolveExecutionDirectoryInput("D:\\parent", "C:\\repo", path, "win32")).toBe("C:\\repo")
    expect(resolveExecutionDirectoryInput("D:\\parent", "\\\\server\\share\\repo", path, "win32"))
      .toBe("\\\\server\\share\\repo")
  })

  test("rejects Windows paths whose meaning depends on ambient drive state", () => {
    expect(() => resolveExecutionDirectoryInput("D:\\parent", "C:repo", path, "win32")).toThrow("drive-relative")
    expect(() => resolveExecutionDirectoryInput("D:\\parent", "C:", path, "win32")).toThrow("drive-relative")
    expect(() => resolveExecutionDirectoryInput("D:\\parent", "\\repo", path, "win32")).toThrow("must include a drive")
    expect(() => resolveExecutionDirectoryInput("D:\\parent", "/repo", path, "win32")).toThrow("must include a drive")
  })
})

describe("the account home selection", () => {
  test("a redirected HOME is the account home every account-global path hangs off, and the data root under it", () => {
    const directories = selectStartupDirectories({ env: { HOME: REDIRECTED_HOME }, cwd: process.cwd() })

    expect(directories.accountHome).toBe(REDIRECTED_HOME)
    expect(directories.userDataRoot).toBe(join(REDIRECTED_HOME, ".flywheel"))
  })
})

describe("selectStartupDirectories", () => {
  test("without an explicit selection the nearest repository above the starting directory owns project state", () => {
    const root = repository()
    const nested = join(root, "packages", "cli")
    mkdirSync(nested, { recursive: true })

    expect(selectStartupDirectories({ env: {}, cwd: nested, home: SOME_HOME })).toEqual({
      userDataRoot: join(SOME_HOME, ".flywheel"),
      accountHome: SOME_HOME,
      ...projectFolders(root),
      executionCwd: nested,
    })
  })

  test("with no repository above it the starting directory owns project state", () => {
    const start = tempDir()

    expect(selectStartupDirectories({ env: {}, cwd: start, home: SOME_HOME }).projectRoot).toBe(start)
  })

  test("the environment overrides repository discovery and the option overrides both without changing the execution directory", () => {
    const root = repository()
    const chosen = join(root, "Projects (2026)", "my app & tools")
    const selected = join(root, "selected")
    mkdirSync(chosen, { recursive: true })
    mkdirSync(selected)
    const env = { FLYWHEEL_PROJECT_ROOT: selected }
    expect(selectStartupDirectories({ env, cwd: root, home: SOME_HOME }).projectRoot).toBe(selected)

    const directories = selectStartupDirectories({
      projectRootOption: chosen,
      env,
      cwd: root,
      home: SOME_HOME,
    })

    expect(directories).toEqual({
      userDataRoot: join(SOME_HOME, ".flywheel"),
      accountHome: SOME_HOME,
      ...projectFolders(chosen),
      executionCwd: root,
    })
  })

  test("an empty environment value selects nothing", () => {
    const root = repository()
    const nested = join(root, "packages")
    mkdirSync(nested)

    expect(selectStartupDirectories({ env: { FLYWHEEL_PROJECT_ROOT: "" }, cwd: nested, home: SOME_HOME }).projectRoot).toBe(root)
  })

  test("an explicit project root is exact, so a directory inside a repository keeps its own state", () => {
    const outer = repository()
    const sandbox = join(outer, ".flywheel", "sessions", "test", "scratch", "uat")
    mkdirSync(sandbox, { recursive: true })

    expect(selectStartupDirectories({ projectRootOption: sandbox, env: {}, cwd: sandbox, home: SOME_HOME }).projectRoot).toBe(sandbox)
  })

  test("both selections are canonicalized through symlinks", () => {
    const root = tempDir()
    const real = join(root, "real")
    const link = join(root, "link")
    mkdirSync(real)
    symlinkSync(real, link)

    expect(selectStartupDirectories({ projectRootOption: link, env: {}, cwd: link, home: SOME_HOME })).toMatchObject({
      projectRoot: real,
      executionCwd: real,
    })
  })

  test("a project root that does not exist is rejected", () => {
    const missing = join(tempDir(), "absent")

    expect(() => selectStartupDirectories({ projectRootOption: missing, env: {}, cwd: process.cwd(), home: SOME_HOME }))
      .toThrow(/project directory does not exist/)
  })

  test("a project root that is not a directory is rejected", () => {
    const file = join(tempDir(), "file.txt")
    writeFileSync(file, "")

    expect(() => selectStartupDirectories({ projectRootOption: file, env: {}, cwd: process.cwd(), home: SOME_HOME }))
      .toThrow(/project directory is not a directory/)
  })
})

describe("monorepo-aware startup directory selection", () => {
  test("the nearest .flywheel directory owns project state even when cwd has a file of that name", () => {
    const root = repository()
    const subproject = join(root, "packages", "app")
    const nested = join(subproject, "src", "features")
    mkdirSync(join(root, ".flywheel"))
    mkdirSync(join(subproject, ".flywheel"), { recursive: true })
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, ".flywheel"), "not a directory")

    expect(selectStartupDirectories({ env: {}, cwd: nested, home: SOME_HOME }).projectRoot).toBe(subproject)
  })

  test("discovery does not inspect sibling projects or ancestors above the nearest Git root", () => {
    const outer = tempDir()
    const root = join(outer, "repo")
    const sibling = join(root, "sibling")
    const nested = join(root, "packages", "app")
    mkdirSync(join(outer, ".flywheel"))
    mkdirSync(join(root, ".git"), { recursive: true })
    mkdirSync(join(sibling, ".flywheel"), { recursive: true })
    mkdirSync(nested, { recursive: true })

    expect(selectStartupDirectories({ env: {}, cwd: nested, home: SOME_HOME }).projectRoot).toBe(root)
  })

  test("interactive selection receives canonical distinct candidates and can choose the starting directory", async () => {
    const root = repository()
    const real = join(root, "packages", "app")
    const link = join(root, "app-link")
    mkdirSync(real, { recursive: true })
    symlinkSync(real, link)
    let received: readonly StartupDirectoryFallbackCandidate[] = []

    const { directories } = await selectInteractiveStartupProject({ env: {}, cwd: link, home: SOME_HOME }, async (candidates) => {
      received = candidates
      return "starting-directory"
    })

    expect(received).toEqual([
      { kind: "git-root", path: root },
      { kind: "starting-directory", path: real },
    ])
    expect(directories.projectRoot).toBe(real)
  })

  test("interactive selection propagates chooser rejection", async () => {
    const root = repository()
    const nested = join(root, "packages", "app")
    mkdirSync(nested, { recursive: true })

    await expect(selectInteractiveStartupProject({ env: {}, cwd: nested, home: SOME_HOME }, async () => { throw new Error("cancelled") }))
      .rejects.toThrow("cancelled")
  })

  test("an explicit project bypasses the chooser even with distinct fallback candidates", async () => {
    const root = repository()
    const nested = join(root, "packages", "app")
    mkdirSync(nested, { recursive: true })
    const { directories } = await selectInteractiveStartupProject({ projectRootOption: nested, env: {}, cwd: nested, home: SOME_HOME }, async () => { throw new Error("unexpected choice") })
    expect(directories.projectRoot).toBe(nested)
  })

  test("collapsed fallback candidates select silently", async () => {
    const root = repository()
    let calls = 0

    const { directories } = await selectInteractiveStartupProject({ env: {}, cwd: root, home: SOME_HOME }, async () => {
      calls += 1
      return "starting-directory"
    })

    expect(directories.projectRoot).toBe(root)
    expect(calls).toBe(0)
  })

  test("deleting an established marker causes a later interactive choice", async () => {
    const root = repository()
    const project = join(root, "packages", "app")
    const marker = join(project, ".flywheel")
    mkdirSync(marker, { recursive: true })
    expect((await selectInteractiveStartupProject({ env: {}, cwd: project, home: SOME_HOME }, async () => { throw new Error("not called") })).directories.projectRoot).toBe(project)

    rmSync(marker, { recursive: true })
    let asked = false
    const selected = await selectInteractiveStartupProject({ env: {}, cwd: project, home: SOME_HOME }, async () => {
      asked = true
      return "git-root"
    })
    expect(asked).toBe(true)
    expect(selected.directories.projectRoot).toBe(root)
  })
})

describe("the global --project-root option", () => {
  test("the separated form is accepted and removed before dispatch", async () => {
    expect(await rootCliAction(["--project-root", "/scratch/project", "events", "maintain", "--stats"])).toEqual({
      kind: "run",
      args: ["events", "maintain", "--stats"],
      projectRootOption: "/scratch/project",
    })
  })

  test("the equals form can follow subcommand arguments", async () => {
    expect(await rootCliAction(["memory", "show", "--json", "--project-root=/scratch/project"])).toEqual({
      kind: "run",
      args: ["memory", "show", "--json"],
      projectRootOption: "/scratch/project",
    })
  })

  test("everything after a literal -- belongs to the command", async () => {
    expect(await rootCliAction(["mcp", "add", "local", "--", "--project-root", "/scratch/project"])).toEqual({
      kind: "run",
      args: ["mcp", "add", "local", "--", "--project-root", "/scratch/project"],
    })
  })

  test("a missing value is rejected", async () => {
    expect(await rootCliAction(["--project-root"])).toEqual({ kind: "error", message: "--project-root requires a value" })
    expect(await rootCliAction(["--project-root", "--print-logs"])).toEqual({ kind: "error", message: "--project-root requires a value" })
    expect(await rootCliAction(["--project-root="])).toEqual({ kind: "error", message: "--project-root requires a value" })
  })

  test("a duplicate is rejected", async () => {
    expect(await rootCliAction(["--project-root", "/scratch/a", "--project-root=/scratch/b"]))
      .toEqual({ kind: "error", message: "--project-root may be given once" })
  })
})
