import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, posix, sep } from "node:path"

import type { OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import type { StartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { resolveEventStoreDbFile, resolveSavedWorkFile } from "../../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface, readCapturedFacts } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { buildClone, clonePlan, planLines } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-clone.js"
import { effectiveProfile, readProfile } from "../../../../../src/orchestration/modules/remote/cli/profile-send.js"
import { sendExport } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-transfer.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { SAVED_WORK_IN_FLIGHT_KIND, writeSavedWork } from "../../../../../src/orchestration/session/control/saved-work.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../../helpers/posix-modes.js"
import { savedScriptRow } from "../../agent-runtime/_command-handover-fixtures.js"
import { loopbackHost, machineHome } from "./_machine-loopback.js"

/** A clone of one project and its account (PI-REMOTE-047, PI-REMOTE-048):
 *  a real tree and store here, and the real receiver on the machine's side. */

const temporary = temporaryDirectories()

function save(path: string, text: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, mode === undefined ? {} : { mode })
}

/** Git as this test repository answers it: `tracked` files, and the rest untracked. */
function git(tracked: readonly string[]): OwnedCommandRunner {
  return async (command) => {
    const answer = (stdout: string, exitCode = 0) => ({ stdout, stdoutBytes: Buffer.from(stdout), stderr: "", exitCode, timedOut: false })
    if (command.includes("config")) return await realGit(command)
    if (command.includes("--others")) return answer(tracked.filter((path) => /(^|\/)(vendor|node_modules)\//.test(path)).map((path) => `${path}\0`).join(""))
    if (command.includes("--cached")) return answer(tracked.filter((path) => command.some((word) => word === `:(literal)${path}` || (word.includes(".env") && path.includes(".env")))).map((path) => `${path}\0`).join(""))
    throw new Error(`unexpected command ${command.join(" ")}`)
  }
}

async function laptop() {
  const accountHome = realpathSync(temporary("fw-laptop-"))
  const root = join(accountHome, "code", "app")
  const directories: StartupDirectories = { accountHome, userDataRoot: join(accountHome, ".flywheel"), projectRoot: accountHome, executionCwd: accountHome }
  save(join(root, ".git", "HEAD"), "ref: refs/heads/main\n")
  save(join(root, ".git", "config"), "[remote \"origin\"]\n\turl = https://me:secret-token@github.com/me/app.git\n")
  mkdirSync(join(root, ".git", "objects"))
  save(join(root, ".git", "refs", "heads", "build", "x"), "1\n")
  save(join(root, ".git", "index.lock"), "")
  save(join(root, ".git", "worktrees", "other", "gitdir"), "/elsewhere\n")
  save(join(root, "src", "main.ts"), "main\n")
  save(join(root, "run.sh"), "#!/bin/sh\n", 0o755)
  symlinkSync("src/main.ts", join(root, "link"))
  save(join(root, "node_modules", "dep", "index.js"), "dep\n")
  save(join(root, "vendor", "kept.c"), "kept\n")
  save(join(root, "vendor", "made.o"), "made\n")
  save(join(root, "notes.txt"), "ignored but mine\n")
  save(join(root, ".DS_Store"), "mac")
  save(join(root, "._run.sh"), "mac")
  save(join(accountHome, "keys", "app.p8"), "PRIVATE KEY\n")
  save(join(root, ".env"), `KEY=${accountHome}/keys/app.p8\nCACHE=${root}/cache\n`)
  save(join(accountHome, ".aws", "config"), "[profile dev]\n")
  save(join(accountHome, ".aws", "credentials"), "aws_secret\n")
  save(join(accountHome, ".flywheel", "memory", "USER.json"), "{}\n")
  prepareWorkspaceState({ ...directories, projectRoot: root }).generation.release()
  const store = createRuntimeEventStore(resolveEventStoreDbFile(root))
  const manager = createSessionManager({ projectRoot: root, executionCwd: root, store, writer: store })
  const chat = await manager.createChat({ name: "saved", initialState: "inactive", authProfileId: "home" })
  await writeSavedWork(store, savedScriptRow({ sessionId: chat, conversationId: "saved" }))
  await store.close()
  save(resolveSavedWorkFile(root, chat, "code-bg-previous"), "every value of the script")
  save(join(root, ".flywheel", "sessions", chat, "note.md"), "note\n")
  save(join(root, ".flywheel", "sessions", chat, "owner.pid"), "1\n")
  save(join(root, ".flywheel", "log", "x.log"), "log\n")
  save(join(root, ".flywheel", "cloud-agents", "git", "tree.git", "objects", "ab", "cd"), "a private file that nobody allowed")
  save(join(root, ".flywheel", "session-summary.sqlite"), "derived")
  const input = {
    directories, runCommand: git(["src/main.ts", "vendor/kept.c"]), error: (line: string) => { warnings.push(line) },
    profiles: () => ({ id: "work", availableProfiles: [{ id: "home", displayName: "Home" }, { id: "work", displayName: "Work" }, { id: "spare", displayName: "Spare" }], retirements: {} }),
    continued: undefined, privateFiles: true, extraProfile: undefined,
  }
  const warnings: string[] = []
  return { accountHome, root, directories, chat, input, warnings }
}

function names(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((path) => !path.startsWith(".flywheel")).map((path) => path.split(sep).join("/")).sort()
}

/** Every entry of `folder` with its mode, size and time. */
function state(folder: string): readonly string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().map((path) => {
    const { mode, size, mtimeMs } = lstatSync(join(folder, path))
    return [path, (mode & 0o777).toString(8), size, mtimeMs].join(" ")
  })
}

test("reading this computer's settings and profiles for a clone changes nothing here", async () => {
  const { directories, root } = await laptop()
  save(join(directories.userDataRoot, "auth", "profiles", "Work", "auth.json"), JSON.stringify({ exa: { type: "api_key", key: "fixture" } }))
  save(join(directories.userDataRoot, "flywheel.toml"), `theme = "dark"\n[auth.project_profiles]\n${JSON.stringify(root)} = "Work"\n`)
  const before = state(directories.userDataRoot)
  expect(effectiveProfile(directories, root).id).toBe("work")
  expect(readProfile(directories, "work")).toMatchObject({ displayName: "Work", providers: [{ providerId: "exa" }], models: { kind: "read" } })
  expect(state(directories.userDataRoot)).toEqual(before)
})

test("the machine gets the project with its chats, private files and account files, and nothing else", async () => {
  const { accountHome, root, chat, input, warnings, directories } = await laptop()
  const home = machineHome(temporary("fw-box-"))
  const storeBefore = readFileSync(resolveEventStoreDbFile(root))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async (paths) => paths.map(() => false) }, input)
  expect(plan.profiles.map(({ id }) => id)).toEqual(["home", "work"])
  const shown = planLines(plan, "box", undefined).join("\n")
  for (const text of [join(root, ".env"), join(accountHome, "keys", "app.p8"), "Home, Work (default)", "mise and direnv", "box"]) expect(shown).toContain(text)

  const sealed = await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input)
  const machine = loopbackHost(home)
  await sendExport(machine.host, sealed, { print: () => {} })

  const app = posix.join(home, "code", "app")
  expect(warnings).toEqual([])
  expect(names(app)).toEqual([".env", ".git", ".git/HEAD", ".git/config", ".git/info", ".git/info/exclude", ".git/objects", ".git/refs", ".git/refs/heads", ".git/refs/heads/build", ".git/refs/heads/build/x", "link", "notes.txt", "run.sh", "src", "src/main.ts", "vendor", "vendor/kept.c"])
  expect(readFileSync(join(app, ".git", "config"), "utf8")).toBe("[remote \"origin\"]\n\turl = \"https://github.com/me/app.git\"\n")
  expect(readFileSync(join(app, ".env"), "utf8")).toBe(`KEY=${home}/keys/app.p8\nCACHE=${app}/cache\n`)
  expect(readFileSync(join(home, "keys", "app.p8"), "utf8")).toBe("PRIVATE KEY\n")
  expect(readFileSync(join(home, ".aws", "config"), "utf8")).toBe("[profile dev]\n")
  if (POSIX_FILE_MODES) {
    expect(statSync(join(app, "run.sh")).mode & 0o777).toBe(0o755)
    for (const file of [join(app, ".env"), join(home, "keys", "app.p8"), join(home, ".aws", "config")]) expect(statSync(file).mode & 0o777).toBe(0o600)
  }
  expect(existsSync(join(home, ".aws", "credentials"))).toBe(false)
  expect(existsSync(join(home, ".flywheel", "memory", "USER.json"))).toBe(true)
  expect(readdirSync(join(app, ".flywheel", "sessions", chat))).toEqual(["note.md"])
  for (const gone of ["log", "saved-work", "cloud-agents", "session-summary.sqlite", "project-generation.lock"]) expect(existsSync(join(app, ".flywheel", gone))).toBe(false)

  const copy = createRuntimeEventStore(resolveEventStoreDbFile(app))
  try {
    const copied = asAsyncEventReadSurface(copy)
    expect((await readCapturedFacts(copied, { types: ["session.created"], sessionId: chat })).map(({ payload }) => payload)).toMatchObject([{ kind: "chat", executionCwd: app }])
    // Only a POSIX computer takes the machine's folder for a valid one, and so reads the chat as the machine does.
    if (sep === posix.sep) expect(await createSessionManager({ projectRoot: app, executionCwd: app, projectionReader: copied, writer: copy }).read(chat)).toMatchObject({ kind: "chat", executionCwd: app })
    expect(await copy.sessionsWithInFlight(SAVED_WORK_IN_FLIGHT_KIND)).toEqual([])
  } finally { await copy.close() }
  expect(readFileSync(resolveEventStoreDbFile(root)).equals(storeBefore)).toBe(true)
  expect(existsSync(resolveSavedWorkFile(root, chat, "code-bg-previous"))).toBe(true)
  expect(readdirSync(join(directories.userDataRoot, "uploads"))).toEqual([])
})

test("private files that nobody allowed stay here, and an existing folder on the machine stays as it is", async () => {
  const { root, accountHome, input, directories } = await laptop()
  const home = machineHome(temporary("fw-box-"))
  const withheld = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, { ...input, privateFiles: false })
  expect(planLines(withheld, "box", undefined).join("\n")).toContain("stay here")
  await sendExport(loopbackHost(home).host, await buildClone(withheld, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  expect(existsSync(join(home, "code", "app", "notes.txt"))).toBe(true)
  expect(existsSync(join(home, "code", "app", ".env"))).toBe(false)
  expect(existsSync(join(home, "keys"))).toBe(false)

  const other = machineHome(temporary("fw-box-"))
  const occupied = await clonePlan({ root, label: "app" }, { home: other, exists: async () => [true] }, input)
  expect(planLines(occupied, "box", undefined).join("\n")).toContain("stays as it is")
  const result = await sendExport(loopbackHost(other).host, await buildClone(occupied, join(directories.userDataRoot, "uploads", "two"), input), { print: () => {} })
  expect(result.placement).toBeUndefined()
  expect(existsSync(join(other, "code"))).toBe(false)
  expect(readFileSync(join(other, ".aws", "config"), "utf8")).toBe(readFileSync(join(accountHome, ".aws", "config"), "utf8"))
})

test("a chat of a deleted profile takes the profile that the person moved it to, under both ids", async () => {
  const { root, input } = await laptop()
  const profiles = () => ({ id: "work", availableProfiles: [{ id: "work", displayName: "Work" }, { id: "office", displayName: "Office" }], retirements: { home: "office", older: "office" } })
  const plan = await clonePlan({ root, label: "app" }, { home: "/home/box", exists: async () => [false] }, { ...input, profiles })
  expect(plan.profiles).toEqual([{ id: "office", displayName: "Office", retired: ["home"] }, { id: "work", displayName: "Work", retired: [] }])
})

/** Runs the real Git, without the settings of the account that runs the tests. */
const realGit: OwnedCommandRunner = async (command) => {
  const ran = Bun.spawnSync([...command], { windowsHide: true, env: { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })
  return { stdout: ran.stdout.toString(), stdoutBytes: ran.stdout, stderr: ran.stderr.toString(), exitCode: ran.exitCode, timedOut: false }
}

async function inGit(root: string, ...args: readonly string[]) {
  const ran = await realGit(["git", "-C", root, "-c", "user.name=a", "-c", "user.email=a@example.test", ...args])
  if (ran.exitCode !== 0) throw new Error(ran.stderr)
  return ran.stdout
}

/** A Git project with no chats, and a machine that takes its clone. */
async function repository() {
  const accountHome = realpathSync(temporary("fw-laptop-"))
  const root = join(accountHome, "code", "app")
  const home = machineHome(temporary("fw-box-"))
  mkdirSync(root, { recursive: true })
  await inGit(root, "init", "-q")
  const warnings: string[] = []
  const input = {
    directories: { accountHome, userDataRoot: join(accountHome, ".flywheel"), projectRoot: accountHome, executionCwd: accountHome },
    runCommand: realGit, error: (line: string) => { warnings.push(line) },
    profiles: () => ({ id: "default", availableProfiles: [], retirements: {} }),
    continued: undefined, privateFiles: true, extraProfile: undefined,
  }
  const plan = async (privateFiles = true, project = root) => await clonePlan({ root: project, label: basename(project) }, { home, exists: async () => [false] }, { ...input, privateFiles })
  const send = async (planned: Awaited<ReturnType<typeof plan>>) => {
    const sealed = await buildClone(planned, join(accountHome, ".flywheel", "uploads", "one"), input)
    await sendExport(loopbackHost(home).host, sealed, { print: () => {} })
    return sealed
  }
  return { accountHome, root, home, app: posix.join(home, "code", "app"), warnings, plan, send }
}

test.each([true, false])("the private files that go are those that the plan showed, in every repository of the project (allowed: %p)", async (allowed) => {
  const { root, app, plan, send } = await repository()
  const nested = join(root, "nested")
  save(join(root, ".env"), "TOKEN=top\n")
  save(join(root, ".env.example"), "TOKEN=\n")
  save(join(root, "build", ".env"), `CACHE=${root}/cache\n`)
  save(join(root, "notes.txt"), "mine\n")
  await inGit(root, "add", ".env.example")
  mkdirSync(nested)
  await inGit(nested, "init", "-q")
  save(join(nested, ".gitignore"), ".env\nkey.pem\n")
  save(join(nested, ".env"), `KEY=${nested}/key.pem\n`)
  save(join(nested, "key.pem"), "PRIVATE KEY\n")
  // uv marks its cache with an empty .git file, which Git refuses to read.
  save(join(root, "uv-cache", ".git"), "")
  save(join(root, "uv-cache", ".env"), "TOKEN=cache\n")
  save(join(root, ".flywheel", "sessions", "one", "scratch", ".env"), "TOKEN=chat\n")
  const planned = await plan(allowed)
  const shown = [".env", ".flywheel/sessions/one/scratch/.env", "build/.env", "nested/.env", "nested/key.pem", "uv-cache/.env"]
  expect(planned.privatePaths.toSorted()).toEqual(shown.map((path) => join(root, path)))
  const lines = planLines(planned, "box", undefined)
  expect(lines.join("\n")).toContain("ignored files")
  expect(lines.filter((line) => line.startsWith(`    ${root}`)).map((line) => line.includes(`${sep}.flywheel${sep}`))).toEqual([true, ...shown.slice(1).map(() => false)])
  save(join(root, ".env.late"), "TOKEN=late\n")

  const sealed = await send(planned)
  expect(sealed.privateFiles.late).toEqual([join(root, ".env.late")])
  expect(existsSync(join(app, ".env.late"))).toBe(false)
  expect(existsSync(join(app, ".env.example")) && existsSync(join(app, "notes.txt"))).toBe(true)
  expect(shown.map((path) => existsSync(join(app, path)))).toEqual(shown.map(() => allowed))
  if (!allowed) return
  if (POSIX_FILE_MODES) expect(shown.map((path) => statSync(join(app, path)).mode & 0o777)).toEqual(shown.map(() => 0o600))
  expect(readFileSync(join(app, "build", ".env"), "utf8")).toBe(`CACHE=${app}/cache\n`)
  expect(readFileSync(join(app, "nested", ".env"), "utf8")).toBe(`KEY=${app}/nested/key.pem\n`)
})

test("a project inside a larger repository says before Start that the whole repository goes, and it does", async () => {
  const { root, app, plan, send } = await repository()
  save(join(root, "packages", "one", "main.ts"), "one\n")
  save(join(root, "packages", "two", "main.ts"), "two\n")
  const planned = await plan(true, join(root, "packages", "one"))
  expect(planLines(planned, "box", undefined)).toContain(`  The whole repository goes, not only this folder: ${root}, to ${app}`)
  expect(planLines(await plan(), "box", undefined).join("\n")).not.toContain("whole repository")
  await send(planned)
  expect(readFileSync(join(app, "packages", "two", "main.ts"), "utf8")).toBe("two\n")
})

test("a private file behind a linked folder goes to its real place, AWS credentials never go, and every original stays", async () => {
  const { accountHome, root, home, app, plan, send } = await repository()
  const key = join(accountHome, "shared", "key.p8")
  const credentials = join(accountHome, ".aws", "credentials")
  save(key, "PRIVATE KEY\n".repeat(1000))
  save(credentials, "aws_secret\n")
  symlinkSync(join(accountHome, "shared"), join(root, "certs"))
  symlinkSync("../../shared", join(root, "near"))
  symlinkSync(join(accountHome, ".aws"), join(accountHome, "awslink"))
  save(join(root, ".env"), `KEY=${root}/certs/key.p8\nNEAR=${root}/near/key.p8\nAWS_SHARED_CREDENTIALS_FILE=~/.aws/credentials\nLINKED=~/awslink/credentials\n`)
  const planned = await plan()
  expect(planned.privatePaths.toSorted()).toEqual([join(root, ".env"), key])
  expect(planned.bytes).toBeGreaterThan(statSync(key).size)
  await send(planned)
  expect(readFileSync(key, "utf8")).toBe("PRIVATE KEY\n".repeat(1000))
  expect(readFileSync(credentials, "utf8")).toBe("aws_secret\n")
  expect(readFileSync(join(home, "shared", "key.p8"), "utf8")).toBe("PRIVATE KEY\n".repeat(1000))
  if (POSIX_FILE_MODES) expect(statSync(join(home, "shared", "key.p8")).mode & 0o777).toBe(0o600)
  expect(readFileSync(join(app, ".env"), "utf8").split("\n").slice(0, 3)).toEqual([`KEY=${home}/shared/key.p8`, `NEAR=${home}/shared/key.p8`, `AWS_SHARED_CREDENTIALS_FILE=${home}/.aws/credentials`])
  expect(existsSync(join(home, ".aws", "credentials"))).toBe(false)
  expect(existsSync(join(home, "awslink"))).toBe(false)
})

test("a rebuildable folder gives what Git knows by the rules of the whole tree: links stay links, submodules go, metadata does not", async () => {
  const { accountHome, root, app, warnings, plan, send } = await repository()
  const outside = join(accountHome, "outside", "large.bin")
  const large = "x".repeat(300_000)
  save(outside, large)
  // A submodule as Git lays it out. `git submodule add` makes the same, but takes seconds on a busy computer.
  const submodule = join(root, "vendor", "sub")
  save(join(submodule, "lib.c"), "lib\n")
  mkdirSync(join(root, ".git", "modules", "vendor"), { recursive: true })
  await inGit(submodule, "init", "-q", "--separate-git-dir", join(root, ".git", "modules", "vendor", "sub"))
  await inGit(submodule, "add", ".")
  await inGit(submodule, "commit", "-qm", "library")
  save(join(root, "vendor", "part", "large.bin"), "tracked\n")
  await inGit(root, "add", ".")
  rmSync(join(root, "vendor", "part"), { recursive: true })
  symlinkSync(join(accountHome, "outside"), join(root, "vendor", "part"))
  save(join(root, "vendor", ".DS_Store"), "mac")
  save(join(root, "vendor", "made.o"), "made\n")
  save(join(root, ".gitignore"), "*.o\n")
  await send(await plan())
  expect(warnings).toEqual([])
  expect(readFileSync(outside, "utf8")).toBe(large)
  expect(readdirSync(join(app, "vendor")).sort()).toEqual(["part", "sub"])
  expect(readlinkSync(join(app, "vendor", "part"))).toBe(join(accountHome, "outside"))
  expect(readFileSync(join(app, "vendor", "sub", "lib.c"), "utf8")).toBe("lib\n")
})

test("no credential of any Git setting reaches the machine, and the settings here keep their bytes", async () => {
  const { root, app, plan, send } = await repository()
  const config = join(root, ".git", "config")
  const text = `${readFileSync(config, "utf8")}[remote "origin"]
	url = "https://me:fixture-token@example.test/a \\"b\\".git"
	pushurl = https://fixture-token@example.test/a.git
	fetch = +refs/heads/*:refs/remotes/origin/*
[remote "ssh"] url = ssh://git@example.test/a.git
[http "https://example.test/"]
	extraHeader = "Authorization: Basic fixture-token"
[url "https://fixture-token@example.test/"]
	insteadOf = ex:
[credential]
	helper = "!echo password=fixture-token"
`
  writeFileSync(config, text)
  // A branch can have the name of the settings file.
  save(join(root, ".git", "refs", "heads", "config"), "0000000000000000000000000000000000000000\n")
  await send(await plan())
  expect(readFileSync(config, "utf8")).toBe(text)
  expect(readFileSync(join(app, ".git", "config"), "utf8")).not.toContain("fixture-token")
  const value = async (key: string) => (await inGit(app, "config", "--local", "--get", key)).trim()
  expect(await value("remote.origin.url")).toBe("https://example.test/a \"b\".git")
  expect(await value("remote.origin.fetch")).toBe("+refs/heads/*:refs/remotes/origin/*")
  expect(await value("remote.ssh.url")).toBe("ssh://git@example.test/a.git")
  expect(await value("url.https://example.test/.insteadOf")).toBe("ex:")
  expect(readFileSync(join(app, ".git", "refs", "heads", "config"), "utf8")).toStartWith("0000")
})
