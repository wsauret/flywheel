import { expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"

import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import { accountEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { ServeStartupFailure } from "../../../../../../src/protocol/runtime/serve-handshake.js"
import { ProjectFolderGoneError, projectsDir } from "../../../../../../src/infra/projects/project-records.js"
import { projectEntryDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { createAccountService } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { createProjectPicker } from "../../../../../../src/orchestration/app-service/account/project-management/project-picker.js"
import { discoverProjects } from "../../../../../../src/orchestration/app-service/background/project-discovery.js"
import { claimProjectServing } from "../../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { projectRegistryFixtures } from "../account-project-registry-fixture.js"

const { fixture, registry } = projectRegistryFixtures()

function machine(openProject = async () => ({ async dispose() {} })) {
  const { root, userDataRoot, firstProject, secondProject, folder } = fixture()
  const records = registry(userDataRoot, () => 42, "installed")
  const powerReservation = join(root, "power")
  const service = createAccountService({
    powerReservation,
    selectDirectories: records.directories, isAt: records.isAt, recordTrustedAttach: records.register,
    releases: records.projectReleases("installed"),
    claimProject: async (id) => {
      const directories = records.directories(id)
      return { directories, claim: await claimProjectServing(directories, "installed") }
    },
    openProject,
  })
  service.openAdmission()
  let now = 0
  const picker = createProjectPicker(root, records, service, {
    userDataRoot, lane: "installed", now: () => now,
    backgroundClient: { discover: async (request) => discoverProjects(request) },
  })
  return {
    root, userDataRoot, firstProject, secondProject, folder, records, picker, service, powerReservation,
    nextDay() { now += 86_400_000 },
    [Symbol.asyncDispose]: () => service.dispose(),
  }
}

test("only records are projects; a read never registers neighboring Git folders", async () => {
  await using m = machine()
  const first = m.records.open(m.firstProject)
  m.records.register(first.id)
  m.records.open(m.secondProject)
  const data = m.folder("data")
  mkdirSync(join(data, ".git"))
  mkdirSync(join(m.folder(".hidden"), ".git"))
  writeFileSync(join(m.folder("linked"), ".git"), "gitdir: elsewhere")
  m.folder("plain")
  const phone = m.picker("phone")
  const rows = await phone.read()
  expect(rows.map(({ name, kind }) => [name, kind]).sort()).toEqual([["data", "new"], ["first", "listed"], ["second", "used"]])
  expect(rows.find(({ name }) => name === "first")?.lastActiveAt).toBe(42)
  expect(phone.folders).toBeUndefined()
  expect(JSON.stringify(rows)).not.toContain(m.root)
  expect(m.records.ids()).toHaveLength(2)
  expect(readdirSync(data)).toEqual([".git"])
  const id = rows.find(({ name }) => name === "data")!.id
  const other = m.picker("other")
  await other.read()
  expect((await other.add({ kind: "offer", id })).kind).toBe("refused")
  const added = await m.picker("phone").add({ kind: "offer", id })
  expect(added).toEqual({ kind: "added", project: m.records.list().find(({ projectRoot }) => projectRoot === data)!.id })
})

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an inaccessible parent and neighbor leave the other suggestions and all projects available", async () => {
  await using m = machine()
  const parent = m.folder("private")
  m.records.open(m.folder(join("private", "api")))
  m.records.open(m.firstProject)
  mkdirSync(join(m.secondProject, ".git"))
  const blocked = m.folder("blocked")
  using info = spyOn(Log.create({ service: "project-discovery" }), "info")
  try {
    chmodSync(parent, 0o100)
    chmodSync(blocked, 0)
    expect((await m.picker("phone").read()).map(row => row.name).sort()).toEqual(["api", "first", "second"])
    expect(info.mock.calls).toEqual([[expect.any(String), { count: 2, code: "EACCES" }]])

    chmodSync(parent, 0)
    const phone = m.picker("phone")
    const api = (await phone.read()).find(row => row.name === "api")!
    const choice = { kind: "offer", id: api.id } as const
    expect(await phone.add(choice)).toEqual({ kind: "refused", reason: "Flywheel cannot read that folder. Check its permissions." })
    chmodSync(parent, 0o700)
    expect((await phone.add(choice)).kind).toBe("refused")
  } finally {
    chmodSync(blocked, 0o700)
    chmodSync(parent, 0o700)
  }
})

test("equal project labels use short paths on the terminal and stable IDs on devices", async () => {
  await using m = machine()
  const parents = ["first", "second"]
  const roots = parents.map(parent => m.folder(join(parent, "api")))
  const ids = roots.map(root => m.records.open(root).id)
  const phone = await m.picker("phone").read()
  expect(phone.map(row => row.name).sort()).toEqual(ids.map(id => id.slice(-6) + " · api").sort())
  const neighbors = parents.map(parent => m.folder(join(parent, "data")))
  for (const root of neighbors) mkdirSync(join(root, ".git"))
  const names = async () => (await m.picker("phone").read()).filter(row => row.kind === "new").map(row => row.name).sort()
  const labels = await names()
  expect(new Set(labels).size).toBe(2)
  for (const label of labels) expect(label).toMatch(/^[a-f0-9]{6} · data$/)
  expect(await names()).toEqual(labels)
  const terminal = await m.picker("terminal", true).read()
  expect(terminal.map(row => row.name).sort()).toEqual([...roots, ...neighbors].map(root => root.replace(m.root, "~")).sort())
})

test("a missing folder is not a stale offer, and a disappearance during selection is logged once", async () => {
  await using m = machine()
  m.records.open(m.firstProject)
  const phone = m.picker("phone")
  const [before] = await phone.read()
  rmSync(m.firstProject, { recursive: true })
  using info = spyOn(Log.create({ service: "project-picker" }), "info")
  expect(await phone.add({ kind: "offer", id: before!.id })).toMatchObject({ kind: "refused" })
  expect(info.mock.calls).toEqual([[expect.any(String), { cause: "ENOENT", local: false }]])
  const [after] = await phone.read()
  expect(await phone.add({ kind: "offer", id: after!.id })).toEqual({ kind: "refused", reason: "The project folder is gone." })
})

test("the terminal receives open failures but a device receives only path-free reasons", async () => {
  let failure: Error = new ServeStartupFailure("upgrade", { kind: "state-from-newer-release", stateEpoch: 5, readableEpoch: 4 })
  await using m = machine(async () => { throw failure })
  m.records.open(m.firstProject)
  const open = async (local: boolean) => {
    const client = m.picker(local ? "terminal" : "phone", local)
    const [row] = await client.read()
    const result = await client.add({ kind: "offer", id: row!.id })
    if (result.kind !== "refused") throw new Error("expected a refusal")
    return result.reason
  }
  using info = spyOn(Log.create({ service: "project-picker" }), "info")
  expect(await open(false)).toContain("Update Flywheel")
  expect(await open(true)).toContain("Update Flywheel")
  failure = new ServeStartupFailure("moved", { kind: "project-moved", projectRoot: m.root })
  expect(await open(false)).not.toContain(m.root)
  expect(await open(true)).toContain(m.root)
  failure = new ProjectFolderGoneError(m.root)
  expect(await open(false)).toBe("The project folder is gone.")
  failure = new Error("This machine is stopping. Try again after it starts.")
  expect(await open(true)).toBe(failure.message)
  failure = new Error(m.root)
  expect(await open(false)).not.toContain(m.root)
  expect(info).not.toHaveBeenCalled()
})

test("a device learns when to retry a stopping machine or update for an unreadable release", async () => {
  await using m = machine()
  const { id } = m.records.open(m.firstProject)
  const store = createSqliteEventStore(accountEventStoreDbFile(m.userDataRoot))
  try {
    await store.putInFlight("serve:installed", "account.project_release", id, { version: 99 })
  } finally {
    store.close()
  }
  const phone = m.picker("phone")
  const [row] = await phone.read()
  const choice = { kind: "offer", id: row!.id } as const
  writeFileSync(m.powerReservation, "")
  utimesSync(m.powerReservation, new Date(), new Date(Date.now() + 60_000))
  const stopping = await phone.add(choice)
  rmSync(m.powerReservation)
  const unreadable = await phone.add(choice)
  expect([stopping, unreadable]).toEqual([
    { kind: "refused", reason: "This machine is stopping. Try again after it starts." },
    { kind: "refused", reason: "This version cannot read the project's release record. Update Flywheel and try again." },
  ])
})

test("an offer survives a held refusal, and explicitly opens a released project when the holder leaves", async () => {
  await using m = machine()
  const { id } = m.records.open(m.firstProject)
  await m.service.open(id, "explicit open")
  expect(await m.service.release(id, "request")).toBe("released")
  m.records.forget(id)
  const held = join(m.records.folders(id).stateDir, "project-serving.dev.lock.shared.other")
  writeFileSync(held, JSON.stringify({ pid: process.ppid, owner: "other" }))
  const phone = m.picker("phone")
  const [row] = await phone.read()
  expect(row).toMatchObject({ heldBy: "dev", kind: "used" })
  const typed = await m.picker("terminal", true).folders!(m.firstProject)
  expect(typed.folders).toMatchObject([{ heldBy: "dev", kind: "used" }])
  const choice = { kind: "offer", id: row!.id } as const
  const answer = await phone.add(choice)
  expect(answer).toMatchObject({ kind: "refused", reason: expect.stringContaining("Close") })
  expect(JSON.stringify(answer)).not.toContain(m.root)
  expect(m.service.released(id)).toBeTrue()
  rmSync(held)
  expect(await phone.add(choice)).toEqual({ kind: "added", project: id })
  expect(m.service.released(id)).toBeFalse()
  expect(m.records.read(id)?.projectRoot).toBe(m.firstProject)
})

test("expired offers, replaced folders and deleted records cannot open or recreate a project", async () => {
  await using m = machine()
  m.records.open(m.firstProject)
  mkdirSync(join(m.secondProject, ".git"))
  const phone = m.picker("phone")
  const rows = await phone.read()
  renameSync(m.secondProject, join(m.root, "moved"))
  mkdirSync(m.secondProject)
  expect((await phone.add({ kind: "offer", id: rows.find(row => row.name === "second")!.id })).kind).toBe("refused")
  m.nextDay()
  expect((await phone.add({ kind: "offer", id: rows.find(row => row.name === "first")!.id })).kind).toBe("refused")
  expect(m.records.list()).toEqual([])
  expect(m.records.ids()).toHaveLength(1)
  const active = (await phone.read()).find(row => row.name === "first")
  const [first] = m.records.ids()
  const renamed = join(m.userDataRoot, "removed")
  renameSync(projectEntryDir(m.userDataRoot, first!), renamed)
  expect((await phone.add({ kind: "offer", id: active!.id })).kind).toBe("refused")
  expect(readdirSync(projectsDir(m.userDataRoot))).not.toContain(first)
})

test("the terminal completes paths without opening them and resolves a package through its nearest known project", async () => {
  await using m = machine()
  const terminal = m.picker("terminal", true)
  const folders = terminal.folders!
  mkdirSync(join(m.firstProject, ".git"))
  mkdirSync(join(m.firstProject, "app"))
  const link = (name: string, target: string) => symlinkSync(target, join(m.root, name), process.platform === "win32" ? "junction" : "dir")
  link("shortcut", m.firstProject)
  link("short-home", m.root)
  link("short-account", m.userDataRoot)
  link("short-broken", m.folder("gone"))
  rmSync(join(m.root, "gone"), { recursive: true })
  if (process.platform !== "win32") {
    writeFileSync(join(m.root, "file"), "")
    symlinkSync("file", join(m.root, "short-file"))
  }
  expect((await folders("~/shortcut")).folders).toMatchObject([{ name: "first" }])
  expect((await folders("~/shor")).folders).toEqual([
    expect.objectContaining({ folder: `~${sep}shortcut`, completion: true }),
  ])
  expect((await folders(m.root)).problem).toContain("home")
  expect((await folders("~/missing")).problem).toBeDefined()
  const partial = await folders("~/fi")
  expect(partial.folders).toMatchObject([{ folder: `~${sep}first`, completion: true }])
  expect((await terminal.add({ kind: "offer", id: partial.folders[0]!.id })).kind).toBe("refused")
  const choices = await folders("~/first/app")
  expect(choices.folders.map(row => row.name)).toEqual(["first", "app"])
  expect(m.records.ids()).toEqual([])
  expect((await terminal.add({ kind: "offer", id: choices.folders[0]!.id })).kind).toBe("added")
  expect((await folders("~/first/app")).folders).toMatchObject([{ name: "first", kind: "listed" }])
})

test("a read follows a rename without changing the record, and rejects an unreadable registry", async () => {
  await using m = machine()
  const first = m.records.open(m.firstProject)
  renameSync(m.firstProject, join(m.root, "renamed"))
  const phone = m.picker("phone")
  expect(await phone.read()).toMatchObject([{ name: "renamed" }])
  expect(m.records.entry(first.id).root).toBe(m.firstProject)
  const typed = await m.picker("terminal", true).folders!("~/renamed")
  expect(typed.folders).toMatchObject([{ name: "renamed", kind: "used" }])
  m.records.open(m.secondProject)
  writeFileSync(join(projectEntryDir(m.userDataRoot, first.id), "project.json"), "{")
  expect(await phone.read()).toMatchObject([{ name: "second" }])
  using info = spyOn(Log.create({ service: "project-picker" }), "info")
  const dir = projectsDir(m.userDataRoot)
  const moved = join(m.userDataRoot, "saved")
  renameSync(dir, moved)
  writeFileSync(dir, "")
  await expect(phone.read()).rejects.toThrow()
  expect(info.mock.calls).toEqual([[expect.any(String), { cause: "ENOTDIR", local: false }]])
  rmSync(dir)
  renameSync(moved, dir)
  expect(await phone.read()).toMatchObject([{ name: "second" }])
})
