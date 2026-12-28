import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, posix, sep } from "node:path"

import type { OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import type { ProjectFolders, StartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { projectSettingsFile, resolveEventStoreDbFile, resolveSavedWorkFile } from "../../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface, readCapturedFacts } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { buildClone, clonePlan, planLines } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-clone.js"
import { effectiveProfile, readProfile } from "../../../../../src/orchestration/modules/remote/cli/profile-send.js"
import { sendExport } from "../../../../../src/orchestration/modules/remote/cli/clone/machine-transfer.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { SAVED_WORK_IN_FLIGHT_KIND, writeSavedWork } from "../../../../../src/orchestration/session/control/saved-work.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { accountAt, accountOfEarlierRelease, canonicalTestDirectory, temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../../helpers/posix-modes.js"
import { savedScriptRow } from "../../agent-runtime/_command-handover-fixtures.js"
import { loopbackHost, machineHome } from "./_machine-loopback.js"
import { settleProjectPlace } from "../../../../../src/orchestration/app-service/place/settle-project-place.js"
import { earlierProject, openProject, recordedProjects } from "../../../../../src/infra/projects/project-records.js"
import { projectEntryDir, projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const isEntry = (folder: string): boolean => basename(dirname(folder)) === "projects"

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
    if (command.at(-1) === "./.flywheel/") return answer("")
    if (command.includes("--others")) return answer(tracked.filter((path) => /(^|\/)(vendor|node_modules)\//.test(path)).map((path) => `${path}\0`).join(""))
    if (command.includes("--cached")) return answer(tracked.filter((path) => command.some((word) => word === `:(literal)${path}` || (word.includes(".env") && path.includes(".env")))).map((path) => `${path}\0`).join(""))
    throw new Error(`unexpected command ${command.join(" ")}`)
  }
}

/** How this computer keeps the data of the project. */
type DataPlace = "project folder" | "entry"

/** Moves the data of the project at `root` into its entry, as an open does after the person chose the Flywheel folder. */
async function moveIntoEntry(directories: StartupDirectories, root: string, runCommand: OwnedCommandRunner): Promise<StartupDirectories> {
  const config = join(directories.userDataRoot, "flywheel.toml")
  save(config, `project_data = "flywheel-folder"\n${existsSync(config) ? readFileSync(config, "utf8") : ""}`)
  // While Git changes the files of a project, its data stays.
  rmSync(join(root, ".git", "index.lock"), { force: true })
  const moved = await settleProjectPlace(directories, openProject(directories.userDataRoot, root), { run: runCommand, buildProven: async () => true })
  expect(isEntry(moved.stateDir)).toBe(true)
  return moved
}

/** Opens the project at `root` on the machine as its account service does, and answers the folder that each chat works in. */
async function openOnMachine(home: string, root: string, runCommand: OwnedCommandRunner) {
  const account = accountAt(join(home, ".flywheel"))
  const project = openProject(account.userDataRoot, root)
  const directories = await settleProjectPlace(account, project, { run: runCommand, buildProven: async () => true })
  prepareWorkspaceState(directories).generation.release()
  // The terminal asks whether a new folder is an earlier project only when there is such a project.
  expect(earlierProject(project, recordedProjects(account.userDataRoot))).toBeUndefined()
  const store = createRuntimeEventStore(resolveEventStoreDbFile(directories.stateDir))
  try {
    const created = await readCapturedFacts(asAsyncEventReadSurface(store), { types: ["session.created"] })
    return { directories, chats: Object.fromEntries(created.map(({ sessionId, payload }) => [sessionId, payload.executionCwd])) }
  } finally { await store.close() }
}

/** Makes a chat in the project's store, which works in `executionCwd` or in a scratch folder of its own. */
async function addChat(folders: ProjectFolders, name: string, executionCwd?: string): Promise<string> {
  const store = createRuntimeEventStore(resolveEventStoreDbFile(folders.stateDir))
  try {
    const scratch = join(folders.stateDir, "sessions", name, "scratch", "work")
    if (executionCwd === undefined) mkdirSync(scratch, { recursive: true })
    return await createSessionManager({ ...folders, executionCwd: executionCwd ?? scratch, store, writer: store }).createChat({ name, initialState: "inactive" })
  } finally { await store.close() }
}

async function laptop() {
  const accountHome = realpathSync(temporary("fw-laptop-"))
  const root = join(accountHome, "code", "app")
  const directories: StartupDirectories = { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(accountHome), executionCwd: accountHome }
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
  prepareWorkspaceState({ ...directories, ...projectFolders(root) }).generation.release()
  const store = createRuntimeEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  const manager = createSessionManager({ ...projectFolders(root), executionCwd: root, store, writer: store })
  const chat = await manager.createChat({ name: "saved", initialState: "inactive", authProfileId: "home" })
  await writeSavedWork(store, savedScriptRow({ sessionId: chat, conversationId: "saved" }))
  await store.close()
  save(resolveSavedWorkFile(projectStateDir(root), chat, "code-bg-previous"), "every value of the script")
  save(join(root, ".flywheel", "sessions", chat, "note.md"), "note\n")
  save(join(root, ".flywheel", "sessions", chat, "owner.pid"), "1\n")
  save(join(root, ".flywheel", "log", "x.log"), "log\n")
  save(join(root, ".flywheel", "cloud-agents", "git", "tree.git", "objects", "ab", "cd"), "a private file that nobody allowed")
  save(join(root, ".flywheel", "session-summary.sqlite"), "")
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

/** A lock file that is made and removed again changes only the time of its folder. */
const withoutFolderTimes = (entries: readonly string[]): readonly string[] => entries.map((entry) => entry.replace(/ \S+$/, ""))

test("reading this computer's settings and profiles for a clone changes nothing here", async () => {
  const { directories, root } = await laptop()
  save(join(directories.userDataRoot, "auth", "profiles", "Work", "auth.json"), JSON.stringify({ exa: { type: "api_key", key: "fixture" } }))
  save(join(directories.userDataRoot, "flywheel.toml"), `theme = "dark"\n[auth.project_profiles]\n${JSON.stringify(root)} = "Work"\n`)
  const before = state(directories.userDataRoot)
  expect(effectiveProfile(directories, root).id).toBe("work")
  expect(readProfile(directories, "work")).toMatchObject({ displayName: "Work", providers: [{ providerId: "exa" }], models: { kind: "read" } })
  expect(state(directories.userDataRoot)).toEqual(before)
})

test("the profile of another project here comes from that project's own settings file", async () => {
  const { directories } = await laptop()
  save(join(directories.userDataRoot, "auth", "profiles", "Work", "auth.json"), "{}")
  const other = canonicalTestDirectory(temporary("flywheel-other-project-"))
  save(join(directories.userDataRoot, "flywheel.toml"), `[auth.project_profiles]\n${JSON.stringify(other)} = "stale"\n`)
  const { id } = openProject(directories.userDataRoot, other)
  save(projectSettingsFile(projectEntryDir(directories.userDataRoot, id)), 'auth_profile = "work"\n')
  expect(effectiveProfile(directories, other)).toMatchObject({ id: "work", source: "project" })
})

test("the machine gets the project with its chats, private files and account files, and nothing else", async () => {
  const { accountHome, root, chat, input, warnings, directories } = await laptop()
  const home = machineHome(temporary("fw-box-"))
  const storeBefore = readFileSync(resolveEventStoreDbFile(projectStateDir(root)))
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

  const copy = createRuntimeEventStore(resolveEventStoreDbFile(projectStateDir(app)))
  try {
    const copied = asAsyncEventReadSurface(copy)
    expect((await readCapturedFacts(copied, { types: ["session.created"], sessionId: chat })).map(({ payload }) => payload)).toMatchObject([{ kind: "chat", executionCwd: app }])
    // Only a POSIX computer takes the machine's folder for a valid one, and so reads the chat as the machine does.
    if (sep === posix.sep) expect(await createSessionManager({ ...projectFolders(app), executionCwd: app, projectionReader: copied, writer: copy }).read(chat)).toMatchObject({ kind: "chat", executionCwd: app })
    expect(await copy.sessionsWithInFlight(SAVED_WORK_IN_FLIGHT_KIND)).toEqual([])
  } finally { await copy.close() }
  expect(readFileSync(resolveEventStoreDbFile(projectStateDir(root))).equals(storeBefore)).toBe(true)
  expect(existsSync(resolveSavedWorkFile(projectStateDir(root), chat, "code-bg-previous"))).toBe(true)
  expect(readdirSync(join(directories.userDataRoot, "uploads"))).toEqual([])
})

/** What a machine is before the clone, and where it then keeps the data of the project. */
const MACHINES = [
  ["ran projects of an earlier release", (userDataRoot: string) => { accountOfEarlierRelease(userDataRoot) }, "project folder"],
  ["never had a project", () => {}, "project folder"],
  ["keeps project data in its Flywheel folder", (userDataRoot: string) => { save(join(userDataRoot, "flywheel.toml"), 'project_data = "flywheel-folder"\n') }, "entry"],
] as const satisfies readonly (readonly [string, (userDataRoot: string) => void, DataPlace])[]

// Windows takes no folder of the machine for a valid one, and so cannot open the project as the machine does.
test.skipIf(sep !== posix.sep).each(MACHINES.flatMap(([name, prepare, there]) => (["project folder", "entry"] as const).map((here) => [here, name, prepare, there] as const)))(
  "data in the %s here: a machine that %s opens the project with all its sessions at their folders and without a question", async (here, _name, prepare, there) => {
    const { root, directories, chat, input } = await laptop()
    const folders = here === "entry" ? await moveIntoEntry(directories, root, input.runCommand) : projectFolders(root)
    const scratch = await addChat(folders, "scratch")
    const home = machineHome(temporary("fw-box-"))
    prepare(join(home, ".flywheel"))
    const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
    await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })

    const app = join(home, "code", "app")
    const opened = await openOnMachine(home, app, input.runCommand)
    expect(isEntry(opened.directories.stateDir)).toBe(there === "entry")
    expect(opened.chats).toEqual({ [chat]: app, [scratch]: join(opened.directories.stateDir, "sessions", "scratch", "scratch", "work") })
    expect(existsSync(join(opened.directories.stateDir, "sessions", "scratch", "scratch", "work"))).toBe(true)
    expect(readFileSync(join(opened.directories.stateDir, "sessions", chat, "note.md"), "utf8")).toBe("note\n")
  })

test("a project whose data is in its entry sends it, keeps its settings here and says so, and changes nothing here", async () => {
  const { root, directories, chat, input, warnings } = await laptop()
  const { userDataRoot } = directories
  save(join(userDataRoot, "flywheel.toml"), `[mcp.projects.${JSON.stringify(root)}.servers.docs]\nurl = "https://docs.example.test/mcp"\nheaders = { Authorization = "fixture-secret" }\n`)
  save(join(root, ".flywheel", "skills", "local", "SKILL.md"), "local")
  save(join(root, ".flywheel", "memory", "MEMORY.json"), "project memory")
  save(join(root, ".flywheel", "prompt_history.json"), "[]")
  const { stateDir, settingsDir } = await moveIntoEntry(directories, root, input.runCommand)
  if (settingsDir === undefined) throw new Error("the project has no settings of its own")
  const key = join(stateDir, "sessions", chat, "scratch", "key.pem")
  save(key, "PRIVATE KEY\n")
  save(join(stateDir, "sessions", chat, "scratch", ".env"), `KEY=${key}\n`)
  const before = [state(root), state(userDataRoot)]

  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  const lines = planLines(plan, "box", undefined)
  expect(lines.filter((line) => line.includes(projectSettingsFile(settingsDir)))).toEqual([expect.stringContaining("Not sent")])
  const sessionFiles = lines.indexOf("  Private files of sessions:")
  expect(lines.slice(sessionFiles + 1, lines.indexOf("  Private files:")).toSorted()).toEqual([join(stateDir, "sessions", chat, "scratch", ".env"), key].map((path) => `    ${path}`).toSorted())
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(userDataRoot, "uploads", "one"), input), { print: () => {} })

  rmSync(join(userDataRoot, "uploads"), { recursive: true })
  expect([state(root), state(userDataRoot)].map(withoutFolderTimes)).toEqual(before.map(withoutFolderTimes))
  expect(warnings).toEqual([])
  const app = posix.join(home, "code", "app")
  expect(readdirSync(join(app, ".flywheel")).toSorted()).toEqual(["flywheel.sqlite", "memory", "prompt_history.json", "sessions", "skills"])
  expect(readFileSync(join(app, ".flywheel", "sessions", chat, "scratch", ".env"), "utf8")).toBe(`KEY=${app}/.flywheel/sessions/${chat}/scratch/key.pem\n`)
  expect(readFileSync(join(app, ".flywheel", "sessions", chat, "scratch", "key.pem"), "utf8")).toBe("PRIVATE KEY\n")
  const arrived = readdirSync(home, { recursive: true, encoding: "utf8" })
  expect(arrived.filter((path) => basename(path) === "settings.toml")).toEqual([])
  expect(arrived.filter((path) => statSync(join(home, path)).isFile() && readFileSync(join(home, path), "utf8").includes("fixture-secret"))).toEqual([])
})

test("a project that keeps its data on its own disk sends the prompt history from its entry, and its settings stay here", async () => {
  const { root, directories, input } = await laptop()
  const { userDataRoot } = directories
  // An open leaves this state for a project on another disk, which a test cannot have.
  const entry = projectEntryDir(userDataRoot, openProject(userDataRoot, root).id)
  save(projectSettingsFile(entry), 'auth_profile = "work"\n')
  save(join(entry, "prompt_history.json"), '["earlier"]')
  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  expect(planLines(plan, "box", undefined).join("\n")).toContain(projectSettingsFile(entry))
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(userDataRoot, "uploads", "one"), input), { print: () => {} })
  const arrived = projectStateDir(join(home, "code", "app"))
  expect(readFileSync(join(arrived, "prompt_history.json"), "utf8")).toBe('["earlier"]')
  expect(existsSync(resolveEventStoreDbFile(arrived))).toBe(true)
  expect(existsSync(join(arrived, "settings.toml"))).toBe(false)
})

test("no private file makes setup send the settings of a project, by any of their paths", async () => {
  const { accountHome, root, directories, input } = await laptop()
  const entry = projectEntryDir(directories.userDataRoot, openProject(directories.userDataRoot, root).id)
  const settings = projectSettingsFile(entry)
  save(settings, 'key = "fixture-secret"\n')
  symlinkSync(entry, join(accountHome, "alias"))
  save(join(root, ".env"), `DIRECT=${settings}\nLINKED=~/alias/settings.toml\n`)
  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  expect(plan.privatePaths).toEqual([join(root, ".env")])
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  const arrived = readdirSync(home, { recursive: true, encoding: "utf8" }).map((path) => join(home, path)).filter((path) => lstatSync(path).isFile())
  expect(arrived.filter((path) => readFileSync(path, "utf8").includes("fixture-secret"))).toEqual([])
})

test("the settings file that a move kept apart stays here too, and every other file of its name goes", async () => {
  const { root, directories, input } = await laptop()
  save(join(root, ".flywheel", "settings.toml"), 'key = "fixture-secret"\n')
  save(join(root, ".flywheel", "leave.json"), "a file of the project")
  save(join(root, ".flywheel", "kept-files", "settings.toml"), "one of another folder")
  const { stateDir } = await moveIntoEntry(directories, root, input.runCommand)
  const kept = join(stateDir, "kept-files", "settings.toml")
  expect(readFileSync(kept, "utf8")).toContain("fixture-secret")
  save(join(root, ".env"), `KEPT=${kept}\n`)
  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  expect(plan.privatePaths).toEqual([join(root, ".env")])
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  const arrived = readdirSync(home, { recursive: true, encoding: "utf8" }).map((path) => join(home, path)).filter((path) => lstatSync(path).isFile())
  expect(arrived.filter((path) => readFileSync(path, "utf8").includes("fixture-secret"))).toEqual([])
  const there = join(home, "code", "app", ".flywheel", "kept-files")
  expect(readFileSync(join(there, "leave.json"), "utf8")).toBe("a file of the project")
  expect(readFileSync(join(there, "kept-files", "settings.toml"), "utf8")).toBe("one of another folder")
})

test("a project whose data is in its folder sends a file of the same name in a folder of its own", async () => {
  const { root, directories, input } = await laptop()
  save(join(root, ".flywheel", "kept-files", "settings.toml"), "one of the project")
  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  expect(readFileSync(join(home, "code", "app", ".flywheel", "kept-files", "settings.toml"), "utf8")).toBe("one of the project")
})
test("a project without settings of its own names none in the plan", async () => {
  const { root, input } = await laptop()
  const plan = await clonePlan({ root, label: "app" }, { home: "/home/box", exists: async () => [false] }, input)
  expect(planLines(plan, "box", undefined).join("\n")).not.toContain("settings of app")
})

test("a move of the data that was cut stops the clone, and the reason says what to do", async () => {
  const { root, directories, input } = await laptop()
  const { stateDir } = await moveIntoEntry(directories, root, input.runCommand)
  save(join(stateDir, "move.json"), "{}")
  renameSync(resolveEventStoreDbFile(stateDir), `${resolveEventStoreDbFile(stateDir)}.part`)
  await expect(clonePlan({ root, label: "app" }, { home: "/home/box", exists: async () => [false] }, input)).rejects.toThrow("Open the project in Flywheel")
})

test("the sessions of another Flywheel that did not join the project yet stay here with their files, and the plan says so", async () => {
  const { root, directories, chat, input } = await laptop()
  await moveIntoEntry(directories, root, input.runCommand)
  const own = projectFolders(root)
  rmSync(resolveEventStoreDbFile(own.stateDir))
  prepareWorkspaceState({ ...accountAt(join(temporary("fw-container-"), ".flywheel")), ...own }).generation.release()
  await addChat(own, "container")
  const home = machineHome(temporary("fw-box-"))
  const plan = await clonePlan({ root, label: "app" }, { home, exists: async () => [false] }, input)
  expect(planLines(plan, "box", undefined).filter((line) => line.includes(own.stateDir))).toEqual([expect.stringContaining("Not sent: the sessions of another Flywheel")])
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  expect(readdirSync(join(home, "code", "app", ".flywheel", "sessions"))).toEqual([chat])
})

test("a project that was renamed since its last open has its sessions at their folders on the machine", async () => {
  const { accountHome, root, directories, chat, input } = await laptop()
  const folders = await moveIntoEntry(directories, root, input.runCommand)
  prepareWorkspaceState(folders).generation.release()
  const scratch = await addChat(folders, "scratch")
  const renamed = join(accountHome, "code", "renamed")
  renameSync(root, renamed)
  const home = machineHome(temporary("fw-box-"))
  save(join(home, ".flywheel", "flywheel.toml"), 'project_data = "flywheel-folder"\n')
  const plan = await clonePlan({ root: renamed, label: "renamed" }, { home, exists: async () => [false] }, input)
  await sendExport(loopbackHost(home).host, await buildClone(plan, join(directories.userDataRoot, "uploads", "one"), input), { print: () => {} })
  if (sep !== posix.sep) return
  const app = join(home, "code", "renamed")
  const { directories: { stateDir }, chats } = await openOnMachine(home, app, input.runCommand)
  expect(chats).toEqual({ [chat]: app, [scratch]: join(stateDir, "sessions", "scratch", "scratch", "work") })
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
    directories: { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(accountHome), executionCwd: accountHome },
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

test.skipIf(sep !== posix.sep)("where the repository brings a store, the sessions of the person arrive in the project's entry and the repository's files stay as they are", async () => {
  const { accountHome, root, home, app, plan, send } = await repository()
  const directories = { ...accountAt(join(accountHome, ".flywheel")), ...projectFolders(root), executionCwd: root }
  prepareWorkspaceState({ ...directories, ...accountAt(join(temporary("fw-someone-"), ".flywheel")) }).generation.release()
  const theirs = await addChat(directories, "theirs", root)
  save(join(root, ".flywheel", "skills", "shared", "SKILL.md"), "shared")
  await inGit(root, "add", "--force", ".flywheel/flywheel.sqlite", ".flywheel/skills")
  await inGit(root, "commit", "-qm", "a store")
  const brought = readFileSync(resolveEventStoreDbFile(directories.stateDir))
  const opened = await settleProjectPlace(directories, openProject(directories.userDataRoot, root), { run: realGit, buildProven: async () => true })
  prepareWorkspaceState(opened).generation.release()
  const mine = await addChat(opened, "mine")
  save(join(opened.stateDir, "memory", "MEMORY.json"), "project memory")
  save(join(opened.stateDir, "sessions", "mine", "scratch", ".env"), "TOKEN=chat\n")

  const planned = await plan()
  expect(planLines(planned, "box", undefined).join("\n")).not.toContain("another Flywheel")
  await send(planned)

  expect(readFileSync(join(app, ".flywheel", "flywheel.sqlite")).equals(brought)).toBe(true)
  expect((await inGit(app, "status", "--porcelain", "--untracked-files=no")).trim()).toBe("")
  const there = await openOnMachine(home, app, realGit)
  expect(isEntry(there.directories.stateDir)).toBe(true)
  expect(there.chats).toEqual({ [mine]: join(there.directories.stateDir, "sessions", "mine", "scratch", "work") })
  expect(Object.keys(there.chats)).not.toContain(theirs)
  expect(readFileSync(join(there.directories.stateDir, "memory", "MEMORY.json"), "utf8")).toBe("project memory")
  expect(readFileSync(join(there.directories.stateDir, "sessions", "mine", "scratch", ".env"), "utf8")).toBe("TOKEN=chat\n")
})

/** A Git project that the person moved into its entry with one session, after `commit` made what the repository tracks. */
async function movedRepository(commit: (root: string) => void) {
  const made = await repository()
  const { accountHome, root } = made
  const account = accountAt(join(accountHome, ".flywheel"))
  prepareWorkspaceState({ ...account, ...projectFolders(root) }).generation.release()
  const mine = await addChat(projectFolders(root), "mine")
  commit(root)
  await inGit(root, "add", "--force", ".flywheel/skills")
  await inGit(root, "commit", "-qm", "shared files")
  const { stateDir } = await moveIntoEntry({ ...account, ...projectFolders(root), executionCwd: root }, root, realGit)
  return { ...made, stateDir, mine }
}

test.skipIf(sep !== posix.sep).each([true, false])("where Git tracks a file that the project's data has in another form, both arrive as they are, and only the one outside Git is private (allowed: %p)", async (allowed) => {
  const { root, home, app, stateDir, mine, plan, send } = await movedRepository((folder) => { save(join(folder, ".flywheel", "skills", "one", ".env"), "TOKEN=checkout\n") })
  const own = join(stateDir, "skills", "one", ".env")
  save(own, "TOKEN=entry\n")
  const planned = await plan(allowed)
  expect(planned.privatePaths).toEqual([own])
  await send(planned)
  expect(readFileSync(join(app, ".flywheel", "skills", "one", ".env"), "utf8")).toBe("TOKEN=checkout\n")
  expect((await inGit(app, "status", "--porcelain", "--untracked-files=no")).trim()).toBe("")
  const there = await openOnMachine(home, app, realGit)
  expect(Object.keys(there.chats)).toEqual([mine])
  const arrived = join(there.directories.stateDir, "skills", "one", ".env")
  expect(existsSync(arrived) ? readFileSync(arrived, "utf8") : undefined).toBe(allowed ? "TOKEN=entry\n" : undefined)
  expect(readFileSync(join(root, ".flywheel", "skills", "one", ".env"), "utf8")).toBe("TOKEN=checkout\n")
})

test.skipIf(sep !== posix.sep)("a link that Git tracks in the project's .flywheel folder arrives as a link, and nothing is written through it", async () => {
  const outside = join(realpathSync(temporary("fw-outside-")), "skills")
  save(join(outside, "one", "SKILL.md"), "outside")
  const { root, home, app, stateDir, mine, plan, send } = await movedRepository((folder) => {
    symlinkSync(outside, join(folder, ".flywheel", "skills"))
  })
  rmSync(join(stateDir, "skills"), { recursive: true, force: true })
  save(join(stateDir, "skills", "one", "SKILL.md"), "entry")
  await send(await plan())
  expect(readFileSync(join(outside, "one", "SKILL.md"), "utf8")).toBe("outside")
  expect(readlinkSync(join(app, ".flywheel", "skills"))).toBe(readlinkSync(join(root, ".flywheel", "skills")))
  const there = await openOnMachine(home, app, realGit)
  expect(Object.keys(there.chats)).toEqual([mine])
  expect(readFileSync(join(there.directories.stateDir, "skills", "one", "SKILL.md"), "utf8")).toBe("entry")
})

test.skipIf(sep !== posix.sep).each(MACHINES)("a skill of a project without a session is where a machine that %s looks for it", async (_name, prepare) => {
  const { root, home, app, plan, send } = await repository()
  save(join(root, ".flywheel", "skills", "one", "SKILL.md"), "mine")
  prepare(join(home, ".flywheel"))
  await send(await plan())
  const { directories, chats } = await openOnMachine(home, app, realGit)
  expect(chats).toEqual({})
  expect(readFileSync(join(directories.stateDir, "skills", "one", "SKILL.md"), "utf8")).toBe("mine")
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
