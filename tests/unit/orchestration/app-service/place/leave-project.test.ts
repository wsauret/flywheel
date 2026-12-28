import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"

import { systemSharingRetry } from "../../../../../src/infra/platform/files/windows/windows-file-replacement.js"
import { projectFolders } from "../../../../../src/infra/projects/project-place.js"
import { leftProjects, openProject, projectOfFolder, recordedProjects } from "../../../../../src/infra/projects/project-records.js"
import { finishLeftProjects, leaveProject } from "../../../../../src/orchestration/app-service/place/leave-project.js"
import type { PlaceStep } from "../../../../../src/orchestration/app-service/place/project-data-work.js"
import { endOwnersOfProject, settleProjectPlace } from "../../../../../src/orchestration/app-service/place/settle-project-place.js"
import { readConfigSnapshot } from "../../../../../src/orchestration/config/loader.js"
import { stubIn } from "../../../../../src/orchestration/workspace-state/moved-store.js"
import { acquireProjectStateGeneration } from "../../../../../src/orchestration/workspace-state/project-state-lease.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { openStateDirectory, projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { startRefusalOf } from "../../../../../src/protocol/runtime/serve-handshake.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { addChat, chatsOf, Cut, cutAt, machine, readStore, write } from "./_place-fixture.js"

const temporaryDirectory = temporaryDirectories()

type Machine = ReturnType<typeof machine>

/** Opens the folder at `root` as a start does, and answers where its data is. */
async function open(account: Machine, root = account.root) {
  const directories = await settleProjectPlace(accountAt(account.userDataRoot), openProject(account.userDataRoot, root), { run: account.run, buildProven: async () => true })
  prepareWorkspaceState(directories).generation.release()
  return directories
}

const chatsAt = async (account: Machine, root = account.root) => Object.keys(chatsOf((await open(account, root)).stateDir)).sort()
const idAt = (account: Machine, root = account.root) => openProject(account.userDataRoot, root).id
const otherSystemOpened = (stateDir: string) => {
  write(join(stateDir, "project-generation.lock.shared.container"), JSON.stringify({ pid: 1, owner: "container", v: 1, start: "1", system: "other-system" }))
}

const settingsOf = (account: Machine) => Bun.TOML.parse(fs.readFileSync(account.config, "utf8"))
/** Runs `work` while the account's settings file has a syntax error. */
async function whileUnreadable<T>(account: Machine, work: () => Promise<T>): Promise<T> {
  const settings = fs.readFileSync(account.config, "utf8")
  fs.writeFileSync(account.config, `${settings}\nbroken = = 1\n`)
  try {
    return await work()
  } finally {
    fs.writeFileSync(account.config, settings)
  }
}

/** A project with one chat, whose data is in its entry, or in its folder with files that Git tracks. */
async function projectWithChat(place: "entry" | "folder") {
  const account = machine(temporaryDirectory("flywheel-leave-"))
  if (place === "entry") {
    await account.open()
    account.choose()
  }
  const directories = await open(account)
  await addChat(directories, "chat", account.root)
  write(join(account.root, "src", "app.ts"), "code")
  if (place === "folder") {
    write(join(account.former, "skills", "ours", "SKILL.md"), "of the repository")
    write(join(account.former, "skills", "theirs", "SKILL.md"), "of Flywheel")
    account.track(".flywheel/skills/ours/SKILL.md")
  }
  fs.appendFileSync(account.config, `\n[projects.${JSON.stringify(account.root)}]\nauto_delete_session_days = 3\n\n[projects."/another"]\nauto_delete_session_days = 4\n`)
  return account
}

function expectDeleted(account: Machine, place: "entry" | "folder"): void {
  expect(leftProjects(account.userDataRoot)).toEqual([])
  expect(fs.readdirSync(join(account.userDataRoot, "projects")).filter((name) => name.startsWith(".left"))).toEqual([])
  expect(fs.readFileSync(join(account.root, "src", "app.ts"), "utf8")).toBe("code")
  expect(settingsOf(account)).toHaveProperty("projects", { "/another": { auto_delete_session_days: 4 } })
  if (place === "entry") expect(fs.existsSync(account.former)).toBeFalse()
  else expect(fs.readdirSync(account.former, { recursive: true }).map(String).sort()).toEqual(["skills", join("skills", "ours"), join("skills", "ours", "SKILL.md")])
}

for (const place of ["entry", "folder"] as const) describe(`the deletion of a project whose data is in its ${place}`, () => {
  it("takes all data and keeps the files of the project and of the repository, and the folder then starts a new project", async () => {
    const account = await projectWithChat(place)
    expect(await leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run)).toBeUndefined()
    expect(recordedProjects(account.userDataRoot)).toEqual([])
    expectDeleted(account, place)
    expect(await chatsAt(account)).toEqual([])
  })

  for (const step of ["folder", "settings", "delete"]) it(`shows no project when it is cut before the step "${step}", and the next open finishes it first`, async () => {
    const account = await projectWithChat(place)
    await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt(step))).rejects.toThrow(Cut)
    expect(projectOfFolder(account.userDataRoot, account.root)).toBeUndefined()
    expect(await chatsAt(account)).toEqual([])
    expect(leftProjects(account.userDataRoot)).toEqual([])
    expect(settingsOf(account)).toHaveProperty("projects", { "/another": { auto_delete_session_days: 4 } })
  })

  it.each(["nothing", "folder", "settings"])("takes everything in the folder except what Git tracks (cut before %s)", async (cut) => {
    const account = await projectWithChat(place)
    write(join(account.former, "worktrees", "side", "app.ts"), "side")
    write(join(account.former, "notes.md"), "notes")
    const left = leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt(cut))
    if (cut === "nothing") expect(await left).toBeUndefined()
    else {
      await expect(left).rejects.toThrow(Cut)
      await finishLeftProjects(account.userDataRoot, account.run)
    }
    expect(fs.existsSync(account.former) ? fs.readdirSync(account.former) : []).toEqual(place === "folder" ? ["skills"] : [])
    expect(await chatsAt(account)).toEqual([])
  })

  it("waits, when it was cut, for a Flywheel that opened the store in the folder since", async () => {
    const account = await projectWithChat(place)
    await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt("folder"))).rejects.toThrow(Cut)
    const files = fs.readdirSync(account.former).sort()
    const isKept = async () => {
      await finishLeftProjects(account.userDataRoot, account.run)
      expect(fs.readdirSync(account.former)).toEqual(expect.arrayContaining(files))
      expect(leftProjects(account.userDataRoot)).toHaveLength(1)
    }
    const live = acquireProjectStateGeneration(openStateDirectory(projectStateDir(account.root))).downgrade()
    await isKept()
    await expect(open(account)).rejects.toThrow("another Flywheel process has the folder open")
    live.release()
    otherSystemOpened(account.former)
    await isKept()
    const refusal = startRefusalOf(await open(account).catch((error: unknown) => error))
    expect(refusal).toMatchObject({ kind: "open-on-another-system" })
    await endOwnersOfProject(account.userDataRoot, account.root, Date.now() + 1_000)
    expect(await chatsAt(account)).toEqual([])
    expect(leftProjects(account.userDataRoot)).toEqual([])
  })

  it("changes nothing while the account's settings cannot be read, and one that was cut keeps what it owes until they can", async () => {
    const account = await projectWithChat(place)
    const id = idAt(account)
    const request = { userDataRoot: account.userDataRoot, project: id }
    expect(await whileUnreadable(account, () => leaveProject(request, account.run))).toMatchObject({ kind: "failed", message: expect.stringMatching(/^Nothing was changed\. .*flywheel\.toml.*Correct the file, then try again\.$/) })
    expect(idAt(account)).toBe(id)
    expect(await chatsAt(account)).toHaveLength(1)
    await expect(leaveProject(request, account.run, cutAt("settings"))).rejects.toThrow(Cut)
    await whileUnreadable(account, () => finishLeftProjects(account.userDataRoot, account.run))
    expect(leftProjects(account.userDataRoot)).toHaveLength(1)
    await finishLeftProjects(account.userDataRoot, account.run)
    expectDeleted(account, place)
  })

  it("is finished by the next start of the service too", async () => {
    const account = await projectWithChat(place)
    await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt("folder"))).rejects.toThrow(Cut)
    await finishLeftProjects(account.userDataRoot, account.run)
    expectDeleted(account, place)
  })

  it("changes nothing when it is cut before the project leaves, or while another Flywheel uses the data", async () => {
    const account = await projectWithChat(place)
    const id = idAt(account)
    const { stateDir } = await open(account)
    const chats = chatsOf(stateDir)
    await expect(leaveProject({ userDataRoot: account.userDataRoot, project: id }, account.run, cutAt("leave"))).rejects.toThrow(Cut)
    const other = acquireProjectStateGeneration(openStateDirectory(stateDir)).downgrade()
    expect(await leaveProject({ userDataRoot: account.userDataRoot, project: id }, account.run)).toMatchObject({ kind: "failed" })
    other.release()
    otherSystemOpened(stateDir)
    expect(await leaveProject({ userDataRoot: account.userDataRoot, project: id }, account.run)).toEqual({ kind: "held", by: "another-system" })
    expect(idAt(account)).toBe(id)
    expect(chatsOf(stateDir)).toEqual(chats)
  })
})

it("changes nothing and says why when Windows refuses the folder of the entry, because a program holds a file in it", async () => {
  const account = await projectWithChat("entry")
  const id = idAt(account)
  const entry = account.entry()
  let now = 0
  using _clock = spyOn(systemSharingRetry, "nowMs").mockImplementation(() => {
    now += 10_000
    return now
  })
  using _rename = spyOn(systemSharingRetry, "rename").mockImplementation((from, to) => {
    if (from === entry) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
    fs.renameSync(from, to)
  })
  const refusal = await leaveProject({ userDataRoot: account.userDataRoot, project: id }, account.run)
  expect(refusal).toEqual({ kind: "failed", message: `Nothing was changed, because a program holds a file in ${entry}. Close that program, then try again.` })
  expect(Object.keys(chatsOf(entry))).toHaveLength(1)
  expect(recordedProjects(account.userDataRoot).map((project) => project.id)).toEqual([id])
})

it("has deleted a project once its entry left, also when Windows refuses the rest for now, and the next start finishes it", async () => {
  const account = await projectWithChat("entry")
  const held: PlaceStep = (step) => { if (step === "delete") throw Object.assign(new Error("EBUSY: resource busy or locked, rm"), { code: "EBUSY" }) }
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, held)).toBeUndefined()
  expect(recordedProjects(account.userDataRoot)).toEqual([])
  await finishLeftProjects(account.userDataRoot, account.run)
  expectDeleted(account, "entry")
})

it("never deletes the data of the account home as a project", async () => {
  const account = machine(temporaryDirectory("flywheel-leave-home-"))
  const home = join(account.top, "home")
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account, home) }, account.run)).toEqual({ kind: "account-home" })
  expect(fs.existsSync(account.config) || fs.existsSync(join(account.userDataRoot, "projects"))).toBeTrue()
})

it("leaves the settings of the project that has the path now", async () => {
  const account = await projectWithChat("entry")
  const id = idAt(account)
  fs.rmSync(account.root, { recursive: true })
  fs.mkdirSync(account.root)
  expect(idAt(account)).not.toBe(id)
  const settings = settingsOf(account)
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: id }, account.run)).toBeUndefined()
  expect(settingsOf(account)).toEqual(settings)
})

it("leaves a store that a later project made in the folder since the cut", async () => {
  const account = await projectWithChat("folder")
  await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt("folder"))).rejects.toThrow(Cut)
  fs.rmSync(join(account.former, "flywheel.sqlite"))
  fs.writeFileSync(join(account.former, "flywheel.sqlite"), "of a later project")
  await finishLeftProjects(account.userDataRoot, account.run)
  expect(fs.readFileSync(join(account.former, "flywheel.sqlite"), "utf8")).toBe("of a later project")
})

it.each(["nothing", "folder"])("takes the folder of a project that never had a store, and leaves what Git tracks there (cut before %s)", async (cut) => {
  const account = machine(temporaryDirectory("flywheel-leave-storeless-"))
  const request = { userDataRoot: account.userDataRoot, project: idAt(account) }
  write(join(account.former, "log", "start.jsonl"), "{}")
  write(join(account.former, "skills", "ours", "SKILL.md"), "of the repository")
  account.track(".flywheel/skills/ours/SKILL.md")
  if (cut === "nothing") expect(await leaveProject(request, account.run)).toBeUndefined()
  else {
    await expect(leaveProject(request, account.run, cutAt(cut))).rejects.toThrow(Cut)
    await finishLeftProjects(account.userDataRoot, account.run)
  }
  expect(fs.readdirSync(account.former)).toEqual(["skills"])
  expect(leftProjects(account.userDataRoot)).toEqual([])
})

for (const later of ["a store in the same folder", "another folder"]) it(`leaves ${later} that a later project made since the cut, when the project that left had no store`, async () => {
  const account = machine(temporaryDirectory("flywheel-leave-later-"))
  write(join(account.former, "log", "start.jsonl"), "{}")
  await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt("folder"))).rejects.toThrow(Cut)
  // The first folder stays on the disk, so the next one cannot get its number.
  if (later === "another folder") fs.renameSync(account.former, join(account.top, "earlier"))
  write(join(account.former, later === "another folder" ? "note.txt" : "flywheel.sqlite"), "of a later project")
  const files = fs.readdirSync(account.former)
  await finishLeftProjects(account.userDataRoot, account.run)
  expect(fs.readdirSync(account.former)).toEqual(files)
  expect(leftProjects(account.userDataRoot)).toEqual([])
})

it("deletes a link that took the place of a folder with tracked files, and nothing of what it names", async () => {
  const account = await projectWithChat("folder")
  const outside = join(account.top, "outside")
  write(join(outside, "ours", "SKILL.md"), "not the project's")
  write(join(outside, "theirs.md"), "not the project's")
  fs.rmSync(join(account.former, "skills"), { recursive: true })
  fs.symlinkSync(outside, join(account.former, "skills"), "junction")
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run)).toBeUndefined()
  expect(fs.readdirSync(outside, { recursive: true }).map(String).sort()).toEqual(["ours", join("ours", "SKILL.md"), "theirs.md"])
  expect(fs.existsSync(account.former)).toBeFalse()
})

/** The project `old`, whose folder is gone, and the new project of the folder `new`. */
async function lostAndNew(newPlace: "entry" | "folder", { newChat }: { readonly newChat: boolean }) {
  const account = machine(temporaryDirectory("flywheel-connect-"))
  const old = join(account.top, "old")
  const fresh = join(account.top, "new")
  fs.mkdirSync(old)
  account.choose()
  const earlier = await addChat(await open(account, old), "earlier", old)
  write(join(account.userDataRoot, "projects", idAt(account, old), "memory", "MEMORY.json"), "of the earlier project")
  const id = idAt(account, old)
  fs.rmSync(old, { recursive: true })
  if (newPlace === "folder") fs.writeFileSync(account.config, "")
  fs.mkdirSync(fresh)
  const started = await open(account, fresh)
  const later = newChat ? await addChat(started, "later", fresh) : undefined
  write(join(started.stateDir, "memory", "MEMORY.json"), "of the new project")
  write(join(started.stateDir, "prompts", "mine.md"), "a prompt")
  return { account, id, fresh, newId: idAt(account, fresh), chats: [earlier, ...(later === undefined ? [] : [later])].sort() }
}

for (const newPlace of ["entry", "folder"] as const) describe(`a new project with its data in its ${newPlace} that joins the earlier one`, () => {
  const connect = ({ account, id, newId }: Awaited<ReturnType<typeof lostAndNew>>, step?: PlaceStep) => leaveProject({ userDataRoot: account.userDataRoot, project: newId, into: id }, account.run, step)

  for (const newChat of [false, true]) it(`${newChat ? "brings its chat" : "without a chat only gives its folder"}, and the earlier memory stays`, async () => {
    const both = await lostAndNew(newPlace, { newChat })
    const { account, id, fresh, chats } = both
    expect(await connect(both)).toBeUndefined()
    expect(recordedProjects(account.userDataRoot).map((project) => [project.id, project.root])).toEqual([[id, fresh]])
    const { stateDir } = await open(account, fresh)
    expect(Object.keys(chatsOf(stateDir)).sort()).toEqual(chats)
    expect(Object.values(chatsOf(stateDir))).toEqual(chats.map(() => fresh))
    expect(fs.readFileSync(join(stateDir, "memory", "MEMORY.json"), "utf8")).toBe("of the earlier project")
    if (newPlace === "entry") expect(fs.readFileSync(join(stateDir, "prompts", "mine.md"), "utf8")).toBe("a prompt")
    else expect(stubIn(projectFolders(account.userDataRoot, { id, root: join(account.top, "none") }).stateDir)).toBeUndefined()
  })

  for (const step of ["histories", "files", "others", "settings", "record", "delete"]) {
    if (newPlace === "folder" && (step === "histories" || step === "files")) continue
    it(`cut before the step "${step}", is finished by the next open of the folder, with every chat once`, async () => {
      const both = await lostAndNew(newPlace, { newChat: true })
      const { account, id, fresh, chats } = both
      await expect(connect(both, cutAt(step))).rejects.toThrow(Cut)
      expect(await chatsAt(account, fresh)).toEqual(chats)
      expect(idAt(account, fresh)).toBe(id)
      expect(leftProjects(account.userDataRoot)).toEqual([])
    })
  }

  it("changes nothing while the account's settings cannot be read", async () => {
    const both = await lostAndNew(newPlace, { newChat: true })
    const { account, fresh, newId } = both
    expect(await whileUnreadable(account, () => connect(both))).toMatchObject({ kind: "failed", message: expect.stringContaining("flywheel.toml") })
    expect(idAt(account, fresh)).toBe(newId)
    expect(leftProjects(account.userDataRoot)).toEqual([])
  })

  it("loses no other file that is in its entry", async () => {
    const both = await lostAndNew(newPlace, { newChat: true })
    const { account, id, newId } = both
    write(join(account.userDataRoot, "projects", newId, "notes", "mine.md"), "mine")
    expect(await connect(both)).toBeUndefined()
    expect(fs.readFileSync(join(account.userDataRoot, "projects", id, "notes", "mine.md"), "utf8")).toBe("mine")
  })

  it("changes nothing while another Flywheel uses the earlier project", async () => {
    const both = await lostAndNew(newPlace, { newChat: true })
    const { account, id, fresh, newId } = both
    otherSystemOpened(join(account.userDataRoot, "projects", id))
    expect(await connect(both)).toEqual({ kind: "held", by: "another-system", label: "old" })
    expect(idAt(account, fresh)).toBe(newId)
  })
})

for (const step of ["nothing", "histories", "files", "others", "delete"]) it(`joins an earlier project without a store with all its facts, and its cells name that project (cut before ${step})`, async () => {
  const both = await lostAndNew("entry", { newChat: true })
  const { account, id, newId, fresh } = both
  const entry = (project: string) => join(account.userDataRoot, "projects", project)
  fs.rmSync(join(entry(id), "flywheel.sqlite"))
  const name = recordedProjects(account.userDataRoot).find((project) => project.id === id)?.address.name
  const [chat = ""] = Object.keys(chatsOf(entry(newId)))
  const cell = (projectRoot: string | undefined) => ({ version: 1, owner: { installation: "here", lane: "installed", projectRoot }, imageArn: "arn", imageVersion: "1", requestedAtMs: 1 })
  readStore(entry(newId), (db) => {
    db.query("insert into in_flight (session_id, kind, key, payload) values (?, 'cloud-machine.hold', 'token', ?)").run(chat, JSON.stringify(cell(fresh)))
    db.exec("insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload) values ('of-project', 'papercuts', 0, 'test.project', 1, 1, 'system', 'workspace', '{}'); insert into event_sequence (aggregate_id, seq) values ('papercuts', 0)")
  })
  const connected = leaveProject({ userDataRoot: account.userDataRoot, project: newId, into: id }, account.run, cutAt(step))
  if (step === "nothing") expect(await connected).toBeUndefined()
  else await expect(connected).rejects.toThrow(Cut)
  expect(await chatsAt(account, fresh)).toEqual([chat])
  readStore(entry(id), (db) => {
    expect(db.query<{ payload: string }, [string]>("select payload from in_flight where session_id = ?").all(chat).map(({ payload }) => JSON.parse(payload))).toEqual([cell(name)])
    expect(db.query("select id from event where aggregate_id = 'papercuts'").all()).toEqual([{ id: "of-project" }])
  })
})

for (const earlier of ["without a store", "with a session"]) it(`joins an earlier project ${earlier} at a path that holds the new one, and each session works in its own folder after every open`, async () => {
  const account = machine(temporaryDirectory("flywheel-connect-nested-"))
  account.choose()
  const parent = account.root
  const nested = join(parent, "app")
  const before = earlier === "with a session" ? await addChat(await open(account), "earlier", parent) : undefined
  if (before === undefined) await account.settle()
  const id = idAt(account)
  fs.renameSync(parent, join(account.top, "gone"))
  fs.rmSync(join(account.top, "gone"), { recursive: true })
  fs.mkdirSync(nested, { recursive: true })
  const later = await addChat(await open(account, nested), "later", nested)
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account, nested), into: id }, account.run)).toBeUndefined()
  for (let time = 0; time < 2; time += 1) {
    expect(chatsOf((await open(account, nested)).stateDir)).toEqual({ [later]: nested, ...(before === undefined ? {} : { [before]: nested }) })
    expect(idAt(account, nested)).toBe(id)
  }
})

it("keeps a longer history that both projects have beside the store of the earlier one", async () => {
  const both = await lostAndNew("entry", { newChat: false })
  const { account, id, newId, fresh, chats } = both
  const store = (project: string) => join(account.userDataRoot, "projects", project, "flywheel.sqlite")
  fs.copyFileSync(store(id), store(newId))
  const { Database } = await import("bun:sqlite")
  const db = new Database(store(newId))
  db.exec("insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload) select 'more', aggregate_id, seq + 1, type, version, timestamp, actor, session_id, payload from event where type = 'test.note'")
  db.close()
  expect(await leaveProject({ userDataRoot: account.userDataRoot, project: newId, into: id }, account.run)).toBeUndefined()
  expect(await chatsAt(account, fresh)).toEqual(chats)
  expect(fs.readdirSync(join(account.userDataRoot, "projects", id)).filter((name) => name.startsWith("flywheel-kept-"))).toHaveLength(1)
})

/** An earlier project with its data in its entry, because Git tracks a store in its folder, and with its settings in the
 *  account's file. Its folder is gone, and a new project has the folder at `at`. */
async function lostWithSettings(at: "the same path" | "another path") {
  const account = machine(temporaryDirectory("flywheel-settings-"))
  write(join(account.former, "flywheel.sqlite"), "of the repository".repeat(1_000))
  account.track(".flywheel/flywheel.sqlite")
  const chat = await addChat(await open(account), "earlier", account.root)
  const id = idAt(account)
  fs.appendFileSync(account.config, `\n[projects.${JSON.stringify(account.root)}]\nauto_delete_session_days = 3\n`)
  const root = at === "the same path" ? account.root : join(account.top, "new")
  account.track()
  fs.rmSync(account.root, { recursive: true })
  fs.mkdirSync(root)
  await open(account, root)
  if (root !== account.root) fs.appendFileSync(account.config, `\n[projects.${JSON.stringify(root)}]\nauto_delete_session_days = 9\n`)
  const inForce = async () => {
    const { settingsDir } = await open(account, root)
    return readConfigSnapshot(account.userDataRoot, { projectRoot: root, settingsDir }).config.projects[root]?.auto_delete_session_days
  }
  return { account, id, root, newId: idAt(account, root), chat, inForce }
}

for (const at of ["the same path", "another path"] as const) describe(`the settings of an earlier project that gets the folder of a new one at ${at}`, () => {
  for (const step of [undefined, "others", "settings", "record", "delete"]) it(`stay in force${step === undefined ? "" : `, also when the join is cut before the step "${step}"`}`, async () => {
    const { account, id, root, newId, chat, inForce } = await lostWithSettings(at)
    const joined = leaveProject({ userDataRoot: account.userDataRoot, project: newId, into: id }, account.run, step === undefined ? undefined : cutAt(step))
    if (step === undefined) expect(await joined).toBeUndefined()
    else await expect(joined).rejects.toThrow(Cut)
    expect(await inForce()).toBe(3)
    expect(idAt(account, root)).toBe(id)
    expect(await chatsAt(account, root)).toEqual([chat])
  })
})

it("the open of a folder hands what an ended project still owes there to its port, and only then", async () => {
  const account = await projectWithChat("folder")
  const asked: unknown[] = []
  const finishLeft = async (userDataRoot: string, project: { readonly id: string; readonly root: string }) => {
    asked.push([userDataRoot, project.root])
    throw new Error("the words of the Worker")
  }
  await account.settle({ finishLeft })
  expect(asked).toEqual([])
  await expect(leaveProject({ userDataRoot: account.userDataRoot, project: idAt(account) }, account.run, cutAt("folder"))).rejects.toThrow(Cut)
  await expect(account.settle({ finishLeft })).rejects.toThrow("the words of the Worker")
  expect(asked).toEqual([[account.userDataRoot, account.root]])
  expect(leftProjects(account.userDataRoot)).toHaveLength(1)
})
