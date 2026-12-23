import { describe, expect, it, spyOn } from "bun:test"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as loginAccount from "../../../../src/infra/platform/os-account.js"
import { cloneAuthProfileFiles, prepareTuiUatSandbox, removeUatHome, sandboxEnvironment } from "../../../../scripts/uat/harness.js"
import { harnessShellRestriction, restrictedArgv } from "../../../../src/orchestration/agent-runtime/tools/bash/shell-restriction.js"
import { windowsDirectoryIsOwnerOnly } from "../../../../src/infra/platform/files/windows/windows-private-directory-acl.js"
import { LOGIN_ACCOUNTS_DIRECTORY } from "../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js"

async function entriesAndModes(root: string): Promise<Map<string, number>> {
  const result = new Map<string, number>()
  async function visit(directory: string, relative: string): Promise<void> {
    for (const name of await readdir(directory)) {
      const path = join(directory, name)
      const key = join(relative, name)
      const metadata = await lstat(path)
      result.set(key, metadata.mode)
      if (metadata.isDirectory()) await visit(path, key)
    }
  }
  await visit(root, "")
  return result
}

describe("TUI UAT sandbox", () => {
  it.if(process.platform === "darwin")("restricts shell children even after a home change, without restricting the outside driver", async () => {
    const root = await mkdtemp(join(tmpdir(), "flywheel-uat-shell-"))
    try {
      const store = join(root, "Library", "Keychains")
      const browser = join(root, "Google Chrome.app", "Contents", "MacOS")
      await mkdir(store, { recursive: true })
      await mkdir(browser, { recursive: true })
      await writeFile(join(store, "sample"), "readable")
      const viewer = join(browser, "Google Chrome")
      await writeFile(viewer, "#!/bin/sh\nprintf launched\n", { mode: 0o700 })
      using _login = spyOn(loginAccount, "osAccount").mockReturnValue({ user: "fixture", home: root })
      const restriction = harnessShellRestriction(sandboxEnvironment({ root }))
      const command = ["/bin/sh", "-c", 'export HOME="$1"; /bin/cat "$HOME/Library/Keychains/sample"; "$2" --headless', "probe", root, viewer]
      const run = (cmd: string[]) => Bun.spawnSync(cmd, { env: { HOME: join(root, "isolated") }, windowsHide: true })
      const outside = run(command)
      expect(outside.exitCode).toBe(0)
      expect(outside.stdout.toString()).toBe("readablelaunched")
      const inside = run(restrictedArgv(restriction, command))
      expect(inside.exitCode).toBe(126)
      expect(inside.stdout.toString()).toBe("")
      expect(inside.stderr.toString()).toContain("Operation not permitted")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.if(process.platform === "darwin")("keeps shell children away from the desktop of the person", async () => {
    const root = await mkdtemp(join(tmpdir(), "flywheel-uat-desktop-"))
    try {
      const install = async (...folders: string[]) => {
        const folder = join(root, "Applications", ...folders, "Contents", "MacOS")
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, "Sample"), "#!/bin/sh\nprintf launched\n", { mode: 0o700 })
        return join(folder, "Sample")
      }
      const app = await install("Sample.app")
      const appInFolder = await install("Utilities", "Sample.app")
      // Xcode keeps the python3 of the command line in an app of its own frameworks.
      const commandLineTool = await install("Xcode.app", "Contents", "Developer", "Library", "Frameworks", "Python.app")
      const restriction = harnessShellRestriction(sandboxEnvironment({ root }))
      const run = (...cmd: string[]) => Bun.spawnSync(restrictedArgv(restriction, ["/bin/sh", "-c", '"$@"', "probe", ...cmd]), { windowsHide: true })
      // Each of these is harmless when the restriction fails: none opens a window.
      for (const command of [["/usr/bin/osascript", "-e", "return 1"], ["/usr/bin/open", "-h"], [app], [appInFolder]]) {
        const { exitCode, stderr } = run(...command)
        expect({ command: command[0], exitCode, refused: stderr.toString().includes("Operation not permitted") }).toEqual({ command: command[0], exitCode: 126, refused: true })
      }
      expect(run("/usr/bin/git", "--version").exitCode).toBe(0)
      expect(run(commandLineTool).stdout.toString()).toBe("launched")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("prepares one canonical project and clones the effective profile without changing its source", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "flywheel-uat-test-"))
    const sourceHome = join(scratchRoot, "source-home")
    const project = join(scratchRoot, "source-project")
    const profile = join(sourceHome, ".flywheel", "auth", "profiles", "work")
    await mkdir(profile, { recursive: true, mode: 0o750 })
    await mkdir(project)
    await writeFile(join(profile, "auth.json"), '{"token":"secret"}', { mode: 0o640 })
    await writeFile(join(profile, "profile.json"), '{"displayName":"Work"}', { mode: 0o640 })
    const login = join(profile, LOGIN_ACCOUNTS_DIRECTORY, "one")
    await mkdir(login, { recursive: true })
    await writeFile(join(login, ".claude.json"), '{"oauthAccount":{"accountUuid":"shared"}}')
    await writeFile(join(login, ".credentials.json"), "must not be copied")
    const secondLogin = join(profile, LOGIN_ACCOUNTS_DIRECTORY, "two")
    await mkdir(secondLogin)
    await writeFile(join(secondLogin, ".claude.json"), '{"oauthAccount":{"accountUuid":"second"}}')
    await writeFile(join(sourceHome, ".flywheel", "auth", ".active-profile"), "work", { mode: 0o640 })
    const before = await entriesAndModes(join(sourceHome, ".flywheel"))
    const oldHome = process.env.HOME
    process.env.HOME = sourceHome
    try {
      const sandbox = await prepareTuiUatSandbox({ scratchRoot, sourceProjectRoot: project, config: "[notifications]\ndesktop = false\n" })
      expect(sandbox.project).not.toBe(sandbox.home)
      expect("projectRoot" in sandbox).toBe(false)
      expect(sandbox.authProfile).toBe("work")
      expect(await readFile(join(sandbox.home, ".flywheel", "auth", "profiles", "work", "auth.json"), "utf8")).toContain("secret")
      const clonedProfile = join(sandbox.home, ".flywheel", "auth", "profiles", "work")
      const referenceFiles = await readdir(join(clonedProfile, LOGIN_ACCOUNTS_DIRECTORY))
      expect(referenceFiles).toHaveLength(2)
      const references = await Promise.all(referenceFiles.map(async (name) => JSON.parse(await readFile(join(clonedProfile, LOGIN_ACCOUNTS_DIRECTORY, name), "utf8"))))
      expect(references).toContainEqual({ version: 1, configDir: login })
      expect(references).toContainEqual({ version: 1, configDir: secondLogin })
      if (process.platform === "win32") {
        expect(windowsDirectoryIsOwnerOnly(join(sandbox.home, ".flywheel"))).toBe(true)
        expect(windowsDirectoryIsOwnerOnly(clonedProfile)).toBe(true)
        expect(windowsDirectoryIsOwnerOnly(join(clonedProfile, "auth.json"))).toBe(true)
        expect(windowsDirectoryIsOwnerOnly(join(clonedProfile, "profile.json"))).toBe(true)
      } else {
        expect((await stat(join(clonedProfile, "auth.json"))).mode & 0o777).toBe(0o600)
      }
      expect(await entriesAndModes(join(sourceHome, ".flywheel"))).toEqual(before)
      await removeUatHome(sandbox.home)
    } finally {
      process.env.HOME = oldHome
      await rm(scratchRoot, { recursive: true, force: true })
    }
  })

  it("allows an optional profile descriptor but requires auth credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "flywheel-uat-auth-"))
    const profile = join(root, "profile")
    await mkdir(profile)
    await writeFile(join(profile, "auth.json"), "{}")
    const login = join(profile, LOGIN_ACCOUNTS_DIRECTORY, "one")
    await mkdir(login, { recursive: true })
    await writeFile(join(login, ".claude.json"), '{"oauthAccount":{"accountUuid":"shared"}}')
    await writeFile(join(login, ".credentials.json"), "must not be copied")
    await cloneAuthProfileFiles(profile, join(root, "without-descriptor"))
    expect(await readFile(join(root, "without-descriptor", "auth.json"), "utf8")).toBe("{}")
    const references = join(root, "without-descriptor", LOGIN_ACCOUNTS_DIRECTORY)
    const referenceFiles = await readdir(references)
    expect(referenceFiles).toHaveLength(1)
    expect(JSON.parse(await readFile(join(references, referenceFiles[0]!), "utf8"))).toEqual({ version: 1, configDir: login })
    await rm(join(profile, "auth.json"))
    expect(await cloneAuthProfileFiles(profile, join(root, "missing-auth")).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("auth.json"))
    await rm(root, { recursive: true, force: true })
  })

  it("does not follow linked credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "flywheel-uat-linked-auth-"))
    const profile = join(root, "profile")
    await mkdir(profile)
    await writeFile(join(root, "secret"), "{}")
    await symlink(join(root, "secret"), join(profile, "auth.json"))
    expect(await cloneAuthProfileFiles(profile, join(root, "destination")).catch((error: unknown) => error)).toBeInstanceOf(Error)
    await rm(root, { recursive: true, force: true })
  })

  it("does not migrate legacy account-root credentials", async () => {
    const scratchRoot = await mkdtemp(join(tmpdir(), "flywheel-uat-legacy-"))
    const sourceHome = join(scratchRoot, "home")
    const sourceRoot = join(sourceHome, ".flywheel")
    const project = join(scratchRoot, "project")
    await mkdir(join(sourceRoot, "auth"), { recursive: true })
    await mkdir(project)
    await writeFile(join(sourceRoot, "auth", "auth.json"), '{"legacy":true}')
    const oldHome = process.env.HOME
    process.env.HOME = sourceHome
    try {
      expect(await prepareTuiUatSandbox({ scratchRoot, sourceProjectRoot: project }).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("default"))
      expect(await readFile(join(sourceRoot, "auth", "auth.json"), "utf8")).toContain("legacy")
      expect(await lstat(join(sourceRoot, "auth", "profiles")).catch((error: unknown) => error)).toBeInstanceOf(Error)
    } finally {
      process.env.HOME = oldHome
      await rm(scratchRoot, { recursive: true, force: true })
    }
  })

  it("keeps credential homes until process cleanup succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "flywheel-uat-cleanup-"))
    await writeFile(join(root, "auth.json"), "secret")
    await chmod(root, 0o700)
    try {
      expect(await removeUatHome(root, async () => {
        throw new Error("stop failed")
      }).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("stop failed"))
      expect((await lstat(root)).isDirectory()).toBe(true)
      await removeUatHome(root)
      expect(await lstat(root).catch((error: unknown) => error)).toBeInstanceOf(Error)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
