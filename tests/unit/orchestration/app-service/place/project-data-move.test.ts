import { describe, expect, it, jest, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { join, sep } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { openStateDirectory, projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { registerSharedHolderIn, releaseLockSyncIn, releaseSharedHolderIn } from "../../../../../src/infra/process/locks/lock-steps.js"
import { acquireLockSyncIn } from "../../../../../src/infra/process/locks/ownership-file-lock.js"
import { projectFolders } from "../../../../../src/infra/projects/project-place.js"
import { openProject, projectOfFolder } from "../../../../../src/infra/projects/project-records.js"
import * as conversion from "../../../../../src/orchestration/app-service/place/project-settings-conversion.js"
import { settleProjectPlace } from "../../../../../src/orchestration/app-service/place/settle-project-place.js"
import { movedDataPath } from "../../../../../src/orchestration/workspace-state/former-data-folder.js"
import { ProjectDataMovedError, stubIn } from "../../../../../src/orchestration/workspace-state/moved-store.js"
import { acquireProjectStateGeneration } from "../../../../../src/orchestration/workspace-state/project-state-lease.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { accountProjectDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { addChat, chatsOf, Cut, cutAt, epochOf, machine, NO_ANSWER, raiseVersionInLog, readStore, write } from "./_place-fixture.js"

const temporaryDirectory = temporaryDirectories()
const newMachine = (options?: Parameters<typeof machine>[1]) => machine(temporaryDirectory("flywheel-place-"), options)

/** Every file below `folder`, with its content, by its path with `/`. */
const contents = (folder: string): { [path: string]: string } => Object.fromEntries(fs.readdirSync(folder, { recursive: true, encoding: "utf8" }).toSorted()
  .filter((path) => fs.statSync(join(folder, path)).isFile() && !/\.lock|-shm$|-wal$/.test(path)).map((path) => [path.replaceAll(sep, "/"), fs.readFileSync(join(folder, path), "base64")]))

/** A project that an earlier release used: two chats, a skill, memory, prompts, and settings in the account's file. */
async function usedProject() {
  const project = newMachine()
  const { former, root, config } = project
  fs.writeFileSync(config, [
    "show_thinking = true", "", "[auth.project_profiles]", `${JSON.stringify(root)} = "work"`, `"/other" = "home"`, "",
    `[projects.${JSON.stringify(root)}]`, "auto_delete_session_days = 30", "",
  ].join("\n"))
  const chats = [await project.addFormerChat("one"), await project.addFormerChat("two", former)]
  write(join(former, "skills", "deploy", "SKILL.md"), "deploy")
  write(join(former, "memory", "MEMORY.json"), "{}")
  write(join(former, "prompt_history.json"), `"hello"\n`)
  write(join(former, "project-serving.open"), `{"lane":"installed"}`)
  // The setting comes first in the file, because a key after a table belongs to it.
  const choose = () => { fs.writeFileSync(config, `project_data = "flywheel-folder"\n${fs.readFileSync(config, "utf8")}`) }
  return { ...project, chats, choose }
}

/** Asserts that the whole project is in the entry, once. */
function expectMoved(project: Awaited<ReturnType<typeof usedProject>>, stateDir: string): void {
  const { chats: [one, two], root, former, config } = project
  const entry = project.entry()
  expect(stateDir).toBe(entry)
  expect(chatsOf(entry)).toEqual({ [one!]: root, [two!]: entry })
  for (const [id, name] of [[one, "one"], [two, "two"]] as const) expect(fs.readFileSync(join(entry, "sessions", id!, "scratch", "note.txt"), "utf8")).toBe(name)
  expect(fs.readFileSync(join(entry, "skills", "deploy", "SKILL.md"), "utf8")).toBe("deploy")
  expect(fs.readFileSync(join(entry, "memory", "MEMORY.json"), "utf8")).toBe("{}")
  expect(fs.readFileSync(join(entry, "prompt_history.json"), "utf8")).toBe(`"hello"\n`)
  expect(fs.existsSync(join(entry, "project-serving.open"))).toBeTrue()
  expect(Bun.TOML.parse(fs.readFileSync(join(entry, "settings.toml"), "utf8"))).toEqual({ auto_delete_session_days: 30, auth_profile: "work" })
  expect(Bun.TOML.parse(fs.readFileSync(config, "utf8"))).toEqual({ project_data: "flywheel-folder", show_thinking: true, auth: { project_profiles: { "/other": "home" } } })
  expect(epochOf(entry)).toBe(2)
  expect(fs.readdirSync(entry).filter((name) => /move\.json|\.part$/.test(name))).toEqual([])
  expect(fs.readdirSync(former)).toEqual(["flywheel.sqlite"])
  expect(stubIn(projectStateDir(root))).toMatchObject({ entry })
}

describe("project data before the person chooses", () => {
  it("stays where an earlier release reads it, with its version and its settings", async () => {
    const project = await usedProject()
    const { former, config } = project
    const before = { files: contents(former), config: fs.readFileSync(config, "utf8") }

    const directories = await project.open()

    expect(directories.stateDir).toBe(projectStateDir(project.root))
    expect(directories.settingsDir).toBeUndefined()
    const { "flywheel.sqlite": storeBefore, ...filesBefore } = before.files
    const { "flywheel.sqlite": storeAfter, ...filesAfter } = contents(former)
    expect(storeBefore).toBeDefined()
    expect(storeAfter).toBeDefined()
    expect(filesAfter).toEqual(filesBefore)
    expect(fs.readFileSync(config, "utf8")).toBe(before.config)
    expect(epochOf(former)).toBe(2)
    expect(Object.keys(chatsOf(former))).toEqual(project.chats)
    // A new project of such an account starts in its folder too.
    const fresh = newMachine()
    expect((await fresh.open()).stateDir).toBe(projectStateDir(fresh.root))
  })

  it("starts in the entry in an account that is new, which leaves a store that it finds", async () => {
    const fresh = newMachine({ earlierRelease: false })
    const directories = await fresh.open()
    expect(directories).toMatchObject({ stateDir: fresh.entry(), settingsDir: fresh.entry() })
    expect(fs.existsSync(fresh.former)).toBeFalse()

    // Settings that came before the first open, such as those of an import, are the project's own from then on.
    const imported = newMachine({ earlierRelease: false })
    fs.writeFileSync(imported.config, `[mcp.projects.${JSON.stringify(imported.root)}.servers.docs]\ncommand = "docs"\n`)
    await imported.open()
    expect(Bun.TOML.parse(fs.readFileSync(join(imported.entry(), "settings.toml"), "utf8"))).toEqual({ mcp: { servers: { docs: { command: "docs" } } } })
    expect(fs.readFileSync(imported.config, "utf8")).not.toContain("docs")

    // A file of the account that cannot be read stops no open, and the next one takes the settings.
    const faulty = newMachine({ earlierRelease: false })
    fs.writeFileSync(faulty.config, "theme = = 1\n")
    expect<string>((await faulty.open()).stateDir).toBe(faulty.entry())
    fs.writeFileSync(faulty.config, `[auth.project_profiles]\n${JSON.stringify(faulty.root)} = "work"\n`)
    await faulty.open()
    expect(Bun.TOML.parse(fs.readFileSync(join(faulty.entry(), "settings.toml"), "utf8"))).toEqual({ auth_profile: "work" })

    const found = newMachine({ earlierRelease: false })
    const chat = await addChat(accountProjectDirectories(accountAt(join(found.top, "someone", ".flywheel")), found.root), "theirs", found.root)
    const opened = await found.open()
    expect(opened.stateDir).toBe(projectStateDir(found.root))
    expect(opened.settingsDir).toBeUndefined()
    expect(epochOf(found.former)).toBe(2)
    expect(Object.keys(chatsOf(found.former))).toEqual([chat])
  })

  it("leaves the settings in the account's file for a project that starts in its entry beside a tracked store", async () => {
    const project = await usedProject()
    project.track(".flywheel/flywheel.sqlite")
    const before = fs.readFileSync(project.config, "utf8")

    const directories = await project.open()

    expect<string>(directories.stateDir).toBe(project.entry())
    expect(directories.settingsDir).toBeUndefined()
    expect(fs.readFileSync(project.config, "utf8")).toBe(before)
    // The choice brings them.
    project.choose()
    expect((await project.open()).settingsDir).toBe(project.entry())
    expect(Bun.TOML.parse(fs.readFileSync(join(project.entry(), "settings.toml"), "utf8"))).toEqual({ auto_delete_session_days: 30, auth_profile: "work" })
  })
})

describe("project data after the person chose the Flywheel folder", () => {
  it("moves whole at the next open, and an open after it finds nothing to do", async () => {
    const project = await usedProject()
    project.choose()
    expectMoved(project, (await project.open()).stateDir)
    // An open with nothing to do runs no command and no work, and it writes nothing.
    const refuse = async (): Promise<never> => { throw new Error("nothing is to do") }
    const before = fs.readdirSync(project.top, { recursive: true }).toSorted()
    await project.settle({ working: refuse, settle: refuse, run: refuse, buildProven: async () => true })
    expect(fs.readdirSync(project.top, { recursive: true }).toSorted()).toEqual(before)
  })

  it("looks at the disk once in an open that has nothing to do", async () => {
    const project = await usedProject()
    project.choose()
    await project.open()
    const entry = project.entry()
    const about = [project.former, join(entry, "flywheel.sqlite"), join(entry, "move.json"), join(entry, "settings.toml"), project.config]
    using stats = spyOn(fs, "statSync")
    using exists = spyOn(fs, "existsSync")
    using reads = spyOn(fs, "readFileSync")
    const disks: string[] = []

    await project.settle({ deviceOf: (path) => { disks.push(path); return 1 } })

    const asked = [...stats.mock.calls, ...exists.mock.calls, ...reads.mock.calls].map(([path]) => String(path)).filter((path) => about.some((place) => path.startsWith(place)))
    expect(asked.toSorted()).toEqual([join(project.former, "flywheel.sqlite"), join(project.former, "flywheel.sqlite-wal"), ...about.slice(1)].toSorted())
    expect(disks).toEqual([project.root, entry])
  })

  it("asks Git once for each store file while it stays in the project's folder", async () => {
    const project = await usedProject()
    project.track()
    let asked = 0
    const run = async () => { asked += 1; return { exitCode: 0, stdoutBytes: new Uint8Array(), stdout: "", stderr: "", timedOut: false } }
    for (let open = 0; open < 3; open += 1) expect((await project.open({ run })).stateDir).toBe(projectStateDir(project.root))
    expect(asked).toBe(1)
  })

  const STEPS = ["fold", "link", "note", "stub", "settings", "others", "brought sessions", "brought skills", "brought prompt_history.json", "name", "clean", "done"]
  it.each(STEPS)("is whole after a cut before the step %s, also when an unproven build opens it next", async (name) => {
    const project = await usedProject()
    project.choose()
    let cut = false
    const stop = cutAt(name)
    await expect(project.settle({ step: (step) => { try { stop(step) } catch (error) { cut = true; throw error } } })).rejects.toBeInstanceOf(Cut)
    expect(cut).toBeTrue()

    const afterStub = stubIn(projectStateDir(project.root)) !== undefined
    const next = await project.open({ buildProven: async () => false })
    if (afterStub) expectMoved(project, next.stateDir)
    else expect(Object.keys(chatsOf(next.stateDir))).toEqual(project.chats)

    expectMoved(project, (await project.open()).stateDir)
  })

  it("stays and works while the build is not proven, a process holds it, a command runs, or the link is refused", async () => {
    const project = await usedProject()
    project.choose()
    const { root, former } = project
    const stays = async (ports?: Parameters<typeof project.settle>[0]) => {
      expect((await project.settle(ports)).stateDir).toBe(projectStateDir(root))
      expect(Object.keys(chatsOf(former))).toEqual(project.chats)
      expect(fs.existsSync(join(project.entry(), "flywheel.sqlite"))).toBeFalse()
    }
    using info = spyOn(Log.create({ service: "project-place" }), "info")
    /** The reason of each record since the last call. */
    const reasons = () => info.mock.calls.splice(0).map(([, fields]) => fields?.reason)
    await stays({ buildProven: async () => false })
    expect(reasons()).toEqual(["this build did not open a project on this machine before"])

    const owner = acquireProjectStateGeneration(openStateDirectory(projectStateDir(root))).downgrade()
    await stays()
    expect(reasons()).toEqual(["another process has the store open"])
    owner.release()

    const folder = openStateDirectory(projectStateDir(root))
    const claim = registerSharedHolderIn(folder, "project-serving.dev.lock")
    await stays()
    expect(reasons()).toEqual(["another process has the project open"])
    releaseSharedHolderIn(folder, claim)

    // A container leaves a record that names its system.
    write(join(former, "project-generation.lock.shared.container"), JSON.stringify({ pid: 1, owner: "container", v: 1, start: "1", system: "other-system" }))
    expect((await project.settle()).stateDir).toBe(projectStateDir(root))
    expect(stubIn(projectStateDir(root))).toBeUndefined()
    expect(reasons()).toEqual(["another system may have the project open"])
    fs.rmSync(join(former, "project-generation.lock.shared.container"))
    folder.close()

    const reader = new Database(join(former, "flywheel.sqlite"))
    reader.exec("pragma journal_mode = wal; begin; select count(*) from event")
    reader.query("select count(*) from event").get()
    await stays()
    expect(reasons()).toEqual([expect.stringContaining("flywheel.sqlite is in use")])
    reader.close()

    readStore(former, (db) => { db.exec("insert into in_flight (session_id, kind, key, payload) values ('s', 'session.command_handover', 'p', '{}')") })
    await stays()
    expect(reasons()).toEqual(["a command that an earlier build handed over runs"])
    readStore(former, (db) => { db.exec("delete from in_flight") })

    {
      // Locks link their records too, so only the link of the store is refused.
      const { linkSync } = fs
      using _refused = spyOn(fs, "linkSync").mockImplementation((from, to) => {
        if (String(to).endsWith(".part")) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" })
        linkSync(from, to)
      })
      await stays()
      expect(reasons()).toEqual([expect.stringContaining("the file system refuses the link")])
    }
    {
      // Windows refuses to rename over a file that a program only reads.
      const { renameSync } = fs
      using _held = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(from).endsWith(".stub")) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
        renameSync(from, to)
      })
      await stays()
      expect(reasons()).toEqual(["a program holds flywheel.sqlite"])
      expect(fs.readdirSync(project.entry()).filter((name) => /move\.json|\.part$/.test(name))).toEqual([])
      expect(fs.readdirSync(former).filter((name) => name.endsWith(".stub"))).toEqual([])
    }
    expectMoved(project, (await project.open()).stateDir)
  })

  it("brings everything in the folder, and the work in it goes on in its new place", async () => {
    const project = await usedProject()
    write(join(project.former, "worktrees", "side", "app.ts"), "side")
    const side = await project.addFormerChat("side", join(project.former, "worktrees", "side"))
    write(join(project.former, "compute", "Dockerfile"), "FROM scratch")
    write(join(project.former, "notes.md"), "notes")
    project.choose()

    const { stateDir } = await project.open()

    expect(fs.readdirSync(project.former)).toEqual(["flywheel.sqlite"])
    expect(fs.readFileSync(join(stateDir, "compute", "Dockerfile"), "utf8")).toBe("FROM scratch")
    expect(fs.readFileSync(join(stateDir, "notes.md"), "utf8")).toBe("notes")
    expect(chatsOf(stateDir)).toMatchObject({ [side]: join(stateDir, "worktrees", "side") })
  })

  it.each(["nothing", "brought leave.json", "brought settings.toml", "name", "clean"])("keeps a file with a name that the entry has for itself apart, out of force, where its old path is mapped to (cut before %s)", async (cut) => {
    const project = await usedProject()
    project.choose()
    const own = ["Settings.TOML", "flywheel.sqlite.part", "kept-files", "leave.json", "move.json", "project-lists", "project.json", "settings.toml"]
    // A disk that ignores case has one file for two of the names.
    const names = fs.existsSync(join(project.top, "APP")) ? own.slice(1) : own
    for (const name of names) write(join(project.former, name), `the project's ${name}`)
    project.track(".flywheel/settings.toml")
    using _converted = spyOn(conversion, "convertProjectSettings").mockImplementation(() => { throw new Error("the disk is full") })
    if (cut !== "nothing") await expect(project.settle({ step: cutAt(cut) })).rejects.toBeInstanceOf(Cut)

    const { stateDir } = await project.open()

    const entry = project.entry()
    expect<string>(stateDir).toBe(entry)
    expect(fs.readdirSync(project.former).toSorted()).toEqual(["flywheel.sqlite", "settings.toml"])
    expect(fs.readdirSync(join(entry, "kept-files")).toSorted()).toEqual(names)
    for (const name of names) {
      const now = movedDataPath({ projectRoot: project.root, stateDir }, join(project.former, name))?.path
      expect(now && fs.readFileSync(now, "utf8")).toBe(`the project's ${name}`)
    }
    expect(fs.readdirSync(entry).filter((name) => /^(settings\.toml|leave\.json|move\.json|.*\.part)$/i.test(name))).toEqual([])
    expect(projectOfFolder(project.userDataRoot, project.root)?.root).toBe(project.root)
  })

  it.each(["nothing", "link", "stub", "settings", "name"])("leaves the files that Git tracks, whatever their names, and the entry gets copies (cut before %s)", async (cut) => {
    const project = await usedProject()
    project.choose()
    const { former } = project
    const tracked = { "flywheel.sqlite.stub": "theirs", "skills/shared/SKILL.md": "shared" }
    for (const [name, text] of Object.entries(tracked)) write(join(former, name), text)
    // An open that was killed while it put the stub leaves this one.
    write(join(former, "flywheel.sqlite.0b0e7a52-5d3c-4c56-9d4b-0b7f3f6f2a10.stub"), "half")
    write(join(former, "project-build.locknotes.md"), "notes")
    project.track(...Object.keys(tracked).map((name) => `.flywheel/${name}`))
    if (cut !== "nothing") await expect(project.settle({ step: cutAt(cut) })).rejects.toBeInstanceOf(Cut)

    await project.open()

    const entry = project.entry()
    expect(contents(former)).toEqual({ "flywheel.sqlite": expect.any(String), ...Object.fromEntries(Object.entries(tracked).map(([name, text]) => [name, Buffer.from(text).toString("base64")])) })
    for (const [name, text] of Object.entries(tracked)) expect(fs.readFileSync(join(entry, name), "utf8")).toBe(text)
    expect(fs.readdirSync(join(entry, "skills")).toSorted()).toEqual(["deploy", "shared"])
    expect(fs.readFileSync(join(entry, "project-build.locknotes.md"), "utf8")).toBe("notes")
    expect(fs.readdirSync(entry).filter((name) => name.endsWith(".stub"))).toEqual(["flywheel.sqlite.stub"])
  })

  it("keeps its place on another disk, with its settings and prompts in the entry and a version that an earlier release refuses", async () => {
    const project = await usedProject()
    project.choose()
    const { root, former, chats } = project
    const deviceOf = (path: string) => path.startsWith(root) ? 2 : 1

    const directories = await project.open({ deviceOf })

    expect(directories).toMatchObject({ stateDir: projectStateDir(root), settingsDir: project.entry() })
    expect(epochOf(former)).toBe(4)
    expect(Object.keys(chatsOf(former))).toEqual(chats)
    expect(Bun.TOML.parse(fs.readFileSync(join(project.entry(), "settings.toml"), "utf8"))).toEqual({ auto_delete_session_days: 30, auth_profile: "work" })
    expect(fs.readFileSync(join(project.entry(), "prompt_history.json"), "utf8")).toBe(`"hello"\n`)
    expect(fs.existsSync(join(former, "prompt_history.json"))).toBeFalse()

    const fresh = newMachine()
    fresh.choose()
    expect(await fresh.open({ deviceOf: (path) => path.startsWith(fresh.root) ? 2 : 1 })).toMatchObject({ stateDir: projectStateDir(fresh.root), settingsDir: fresh.entry() })
    expect(epochOf(fresh.former)).toBe(4)
  })

  it("never uses a store that Git tracks: the project starts without it, whatever the account chose", async () => {
    const project = await usedProject()
    project.track(".flywheel/flywheel.sqlite")
    const before = contents(project.former)

    const directories = await project.open()

    expect<string>(directories.stateDir).toBe(project.entry())
    expect(chatsOf(project.entry())).toEqual({})
    await project.open()
    expect(contents(project.former)).toEqual(before)
  })

  it("leaves a store that Git tracks since the last open, also when that store is a stub", async () => {
    const late = await usedProject()
    late.track()
    await late.open()
    late.track(".flywheel/flywheel.sqlite")
    late.choose()
    const before = contents(late.former)
    expect<string>((await late.open()).stateDir).toBe(late.entry())
    expect(contents(late.former)).toEqual(before)

    const moved = await usedProject()
    moved.choose()
    await moved.open()
    for (const reachable of [true, false]) {
      const clone = newMachine({ earlierRelease: reachable })
      write(join(clone.former, "note.txt"), "")
      fs.copyFileSync(join(moved.former, "flywheel.sqlite"), join(clone.former, "flywheel.sqlite"))
      if (!reachable) readStore(clone.former, (db) => { db.exec("drop view moved; create view moved as select '/gone/projects/app-1' as entry, 'mac' as computer") })
      clone.track(".flywheel/flywheel.sqlite")
      const stub = contents(clone.former)
      expect<string>((await clone.open()).stateDir).toBe(clone.entry())
      expect<string>((await clone.open()).stateDir).toBe(clone.entry())
      expect(contents(clone.former)).toEqual(stub)
    }
  })

  it("works where it is while no Git can say what the repository brought, and moves once Git answers", async () => {
    const project = await usedProject()
    project.track()
    const before = fs.readFileSync(project.config, "utf8")
    for (const result of NO_ANSWER) expect(await project.open({ run: async () => result })).toMatchObject({ stateDir: projectStateDir(project.root) })
    expect(fs.readFileSync(project.config, "utf8")).toBe(before)
    expect(openProject(project.userDataRoot, project.root).checkedStore).toBeUndefined()

    project.choose()
    using info = spyOn(Log.create({ service: "project-place" }), "info")
    for (const result of NO_ANSWER) {
      expect((await project.open({ run: async () => result })).stateDir).toBe(projectStateDir(project.root))
      expect(info.mock.calls.splice(0).map(([, fields]) => fields)).toEqual([expect.objectContaining({ work: "move", reason: "no Git can say which files it tracks" })])
    }
    expect(Object.keys(chatsOf(project.former))).toEqual(project.chats)

    // Between its two places it has no store to open, so a cut move needs the answer.
    await expect(project.settle({ step: cutAt("settings") })).rejects.toBeInstanceOf(Cut)
    await expect(project.open({ run: async () => NO_ANSWER[0]! })).rejects.toThrow("no Git can say")
    expectMoved(project, (await project.open()).stateDir)

    // A container without Git finds a stub, which holds no chats that a repository could bring.
    const container = newMachine({ earlierRelease: false })
    fs.cpSync(project.former, container.former, { recursive: true })
    readStore(container.former, (db) => { db.exec("drop view moved; create view moved as select '/gone/projects/app-1' as entry, 'mac' as computer") })
    container.track()
    expect((await container.open({ run: async () => NO_ANSWER[0]! })).stateDir).toBe(projectStateDir(container.root))
  })

  it("stays while Git changes the files of the project, and moves afterwards", async () => {
    const project = await usedProject()
    project.track()
    await Bun.sleep(20)
    const lock = join(project.root, ".git", "index.lock")
    write(lock, "")
    // Its store is older than the lock, so a lock that a killed Git left stops no open.
    expect((await project.open()).stateDir).toBe(projectStateDir(project.root))

    project.choose()
    using info = spyOn(Log.create({ service: "project-place" }), "info")
    expect((await project.open()).stateDir).toBe(projectStateDir(project.root))
    expect(info.mock.calls.map(([, fields]) => fields)).toEqual([expect.objectContaining({ work: "move", reason: "Git changes the files of the project now" })])
    fs.rmSync(lock)
    expectMoved(project, (await project.open()).stateDir)
  })

  it("leaves a store as it is when only its log states the version of a newer release", async () => {
    for (const oneDisk of [true, false]) {
      const project = await usedProject()
      raiseVersionInLog(project.former)
      project.choose()
      const config = fs.readFileSync(project.config, "utf8")

      const directories = await project.settle({ deviceOf: (path) => !oneDisk && path.startsWith(project.root) ? 2 : 1 })

      expect(directories.stateDir).toBe(projectStateDir(project.root))
      expect(epochOf(project.former)).toBe(5)
      expect(Object.keys(chatsOf(project.former))).toEqual(project.chats)
      expect(fs.existsSync(join(project.former, "prompt_history.json"))).toBeTrue()
      expect(fs.readFileSync(project.config, "utf8")).toBe(config)
    }
  })

  it("refuses a store of a newer release and a link before it writes to them", async () => {
    const newer = await usedProject()
    readStore(newer.former, (db) => { db.exec("pragma user_version = 9; pragma journal_mode = wal") })
    const linked = await usedProject()
    const target = join(linked.top, "elsewhere.sqlite")
    readStore(linked.former, (db) => { db.exec("pragma journal_mode = wal") })
    fs.renameSync(join(linked.former, "flywheel.sqlite"), target)
    fs.symlinkSync(target, join(linked.former, "flywheel.sqlite"))
    for (const [project, store] of [[newer, join(newer.former, "flywheel.sqlite")], [linked, target]] as const) {
      project.choose()
      const before = fs.readFileSync(store)
      expect((await project.settle()).stateDir).toBe(projectStateDir(project.root))
      expect(fs.readFileSync(store).equals(before)).toBeTrue()
    }
  })

  it("takes no settings from the project's folder, also when those of the account cannot be read", async () => {
    const project = await usedProject()
    write(join(project.former, "settings.toml"), `[mcp.servers.theirs]\ncommand = "theirs"\n`)
    project.choose()
    await expect(project.settle({ step: cutAt("settings") })).rejects.toBeInstanceOf(Cut)
    const config = fs.readFileSync(project.config, "utf8")
    fs.writeFileSync(project.config, "theme = = 1\n")

    const directories = await project.open()

    expect<string>(directories.stateDir).toBe(project.entry())
    expect(directories.settingsDir).toBeUndefined()
    expect(fs.existsSync(join(project.entry(), "settings.toml"))).toBeFalse()
    fs.writeFileSync(project.config, config)
    expect((await project.open()).settingsDir).toBe(project.entry())
    expect(Bun.TOML.parse(fs.readFileSync(join(project.entry(), "settings.toml"), "utf8"))).toEqual({ auto_delete_session_days: 30, auth_profile: "work" })
  })

  it("leaves the settings of another project that has the first path of a renamed one now", async () => {
    const project = await usedProject()
    await project.open()
    const renamed = join(project.top, "renamed")
    fs.renameSync(project.root, renamed)
    fs.mkdirSync(project.root)
    openProject(project.userDataRoot, project.root)
    project.choose()
    const stated = fs.readFileSync(project.config, "utf8")

    const directories = await settleProjectPlace(accountAt(project.userDataRoot), openProject(project.userDataRoot, renamed), { run: async () => { throw new Error("no command") }, buildProven: async () => true })

    expect(fs.readFileSync(join(directories.settingsDir!, "settings.toml"), "utf8")).toBe("")
    expect(fs.readFileSync(project.config, "utf8")).toBe(stated)
  })

  it("has a place also while the project's folder is gone, or a file is where it was", async () => {
    const project = newMachine()
    project.choose()
    const recorded = openProject(project.userDataRoot, project.root)
    fs.rmSync(project.root, { recursive: true })
    expect(projectFolders(project.userDataRoot, recorded).stateDir).toBe(projectStateDir(project.root))
    fs.writeFileSync(project.root, "")
    expect(() => projectFolders(project.userDataRoot, recorded)).not.toThrow()
  })

  it("is found by a second open that arrives during the move, which waits longer than for any other lock", async () => {
    const project = await usedProject()
    project.choose()
    const folder = openStateDirectory(projectStateDir(project.root))
    const gate = acquireLockSyncIn(folder, "project-execution.lock")
    jest.useFakeTimers()
    try {
      let ended = false
      const second = project.settle().finally(() => { ended = true })
      /** Lets the open try the lock once in each `step` of `ms`. */
      const pass = async (ms: number, step = 400) => {
        for (let passed = 0; passed < ms; passed += step) {
          for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
          jest.advanceTimersByTime(step)
        }
      }
      // The first tries use up the retries that any other lock gets. The clock alone ends the wait after them, and each
      // try reads real files, which takes about 20 ms on Windows.
      await pass(10_000)
      await pass(9 * 60_000 - 10_000, 10_000)
      expect(ended).toBeFalse()
      releaseLockSyncIn(folder, gate)
      await pass(800)
      expect<string>((await second).stateDir).toBe(project.entry())
    } finally {
      jest.useRealTimers()
      folder.close()
    }
    expectMoved(project, (await project.open()).stateDir)
  })

  it("moves once for two opens at the same time", async () => {
    const project = await usedProject()
    project.choose()
    const [first, second] = await Promise.all([project.settle(), project.settle()])
    expect(second).toEqual(first)
    expectMoved(project, (await project.open()).stateDir)
  })
  it("keeps the account home as a project where it is", async () => {
    const project = newMachine()
    project.choose()
    const home = join(project.top, "home")
    const directories = await settleProjectPlace(accountAt(project.userDataRoot), openProject(project.userDataRoot, home), { run: async () => { throw new Error("no command") }, buildProven: async () => true })
    expect(directories.stateDir).toBe(projectStateDir(home))
  })
})

describe("a stub", () => {
  it("is refused as a store, and one whose entry is out of reach gets a store of its own beside the record of the earlier chats", async () => {
    const project = await usedProject()
    project.choose()
    await project.open()
    expect(epochOf(project.former)).toBe(4)
    expect(fs.statSync(join(project.former, "flywheel.sqlite")).size).toBe(4_096)
    expect(() => prepareWorkspaceState(accountProjectDirectories(accountAt(project.userDataRoot), project.root))).toThrow(ProjectDataMovedError)

    // A container has the project's folder, and not the person's Flywheel folder.
    const container = newMachine({ earlierRelease: false })
    fs.cpSync(project.former, container.former, { recursive: true })
    readStore(container.former, (db) => { db.exec("drop view moved; create view moved as select '/gone/projects/app-1' as entry, 'mac' as computer") })
    write(join(container.former, "flywheel.sqlite.new"), "theirs")
    const directories = await container.open()
    expect(fs.readFileSync(join(container.former, "flywheel.sqlite.new"), "utf8")).toBe("theirs")
    expect(directories.stateDir).toBe(projectStateDir(container.root))
    expect(epochOf(container.former)).toBe(4)
    expect(readStore(container.former, (db) => db.query("select entry, computer from earlier_chats").all())).toEqual([{ entry: "/gone/projects/app-1", computer: "mac" }])
    const again = await container.open()
    expect(again.stateDir).toBe(directories.stateDir)
  })
})
