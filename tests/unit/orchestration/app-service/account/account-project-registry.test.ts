import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log"
import { accountEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { changeProject, openProject, projectsDir, recordedProject, type ProjectId } from "../../../../../src/infra/projects/project-records"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service"
import { listedProjects } from "../../../../../src/orchestration/app-service/account/known/known-projects"
import { bring } from "../../../../../src/orchestration/app-service/place/data-files"
import { accountAt } from "../../../../helpers/directories"
import { projectRegistryFixtures } from "./account-project-registry-fixture"

const { fixture, registry, registries } = projectRegistryFixtures()

describe("account project registry", () => {
  it("lists one entry for each opened folder, and keeps the entry of a folder that is gone or forgotten", () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    let timestamp = 10
    const projects = registry(userDataRoot, () => timestamp)

    const first = projects.record({ projectRoot: `${firstProject}/.`, label: "First" })
    timestamp = 20
    const updated = projects.record({ projectRoot: firstProject, label: "Renamed" })
    const second = projects.record({ projectRoot: secondProject, label: "Second" })

    expect(updated).toEqual({ id: first.id, projectRoot: firstProject, label: "Renamed", lastAttachedAt: 20, address: first.address, colorSlot: 0 })
    expect(second.colorSlot).toBe(1)
    expect(projects.list()).toEqual([updated, second])
    expect(existsSync(join(firstProject, ".flywheel"))).toBeFalse()

    projects.forget(first.id)
    expect(projects.read(first.id)).toBeUndefined()
    rmSync(secondProject, { recursive: true })
    expect(projects.list()).toEqual([])
    expect(projects.entry(first.id).id).toBe(first.id)
    expect(projects.entry(second.id).id).toBe(second.id)
    expect(() => projects.directories(second.id)).toThrow("The project folder does not exist")
    expect(existsSync(secondProject)).toBeFalse()
    // Opened again on this machine, it is the same project.
    projects.register(projects.open(firstProject).id)
    expect(projects.list().map(({ id }) => id)).toEqual([first.id])
    expect(projects.read(first.id)?.colorSlot).toBe(0)
  })

  it("keeps the destination's own lists when an older join brings another entry's markers", () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const dev = registry(userDataRoot, () => 10, "dev")
    const first = dev.record({ projectRoot: firstProject, label: "first" })
    const second = dev.record({ projectRoot: secondProject, label: "second", lastAttachedAt: 20 })
    registry(userDataRoot).register(first.id)
    const entries = projectsDir(userDataRoot)
    bring(join(entries, first.id), join(entries, second.id), "project-lists", new Set())

    const reopened = registry(userDataRoot, () => 30, "dev")
    expect(reopened.read(second.id)?.lastAttachedAt).toBe(20)
    expect(registry(userDataRoot).read(second.id)).toBeUndefined()
    reopened.forget(second.id)
    reopened.register(second.id)
    expect(reopened.read(second.id)?.lastAttachedAt).toBe(30)
  })

  it("keeps a committed open in both live and fresh lists if the change notice fails", () => {
    const { userDataRoot, firstProject } = fixture()
    const projects = registry(userDataRoot, () => 10)
    const { id } = projects.open(firstProject)
    const changes = join(projectsDir(userDataRoot), ".changes")
    rmSync(changes)
    mkdirSync(changes)
    using warn = spyOn(Log.create({ service: "project-listing" }), "warn")
    projects.register(id)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(projects.read(id)?.lastAttachedAt).toBe(10)
    rmSync(changes, { recursive: true })
    expect(registry(userDataRoot).read(id)).toEqual(projects.read(id))
  })

  it("splits old entries once, even when an old service rewrites them and a stale client attaches", () => {
    const { userDataRoot, firstProject, secondProject, folder } = fixture()
    const old = openProject(userDataRoot, firstProject)
    const hidden = openProject(userDataRoot, secondProject)
    const never = openProject(userDataRoot, folder("never"))
    changeProject(userDataRoot, old.id, (record) => ({ ...record, lastAttachedAt: 50 }))
    changeProject(userDataRoot, hidden.id, (record) => ({ ...record, forgottenAt: 60 }))
    expect(listedProjects(userDataRoot, "dev").map(({ id }) => id)).toEqual([old.id])

    const installed = registry(userDataRoot, () => 100_000)
    const stale = registry(userDataRoot, () => 200_000)
    const dev = registry(userDataRoot, () => 300_000, "dev")
    expect(installed.read(old.id)?.lastAttachedAt).toBe(50)
    expect(dev.read(old.id)?.lastAttachedAt).toBe(50)
    const rename = fs.renameSync
    {
      using _race = spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
        installed.forget(old.id)
        rename(from, to)
      })
      stale.recordUse(old.id)
    }
    expect(stale.read(old.id)).toBeUndefined()
    expect(listedProjects(userDataRoot)).toEqual([])
    dev.recordUse(old.id)
    for (const { id } of [old, hidden, never]) changeProject(userDataRoot, id, (record) => ({ ...record, lastAttachedAt: 500_000 }))

    expect(registry(userDataRoot).list()).toEqual([])
    expect(registry(userDataRoot, undefined, "dev").list()).toEqual([expect.objectContaining({ id: old.id, lastAttachedAt: 300_000 })])
    expect(listedProjects(userDataRoot)).toEqual([])
    installed.register(old.id)
    expect(installed.read(old.id)?.lastAttachedAt).toBe(100_000)
    dev.forget(old.id)
    installed.reload([old.id])
    expect(installed.listedIn(old.id, "dev")).toBeFalse()
    expect(installed.listedIn(old.id, "installed")).toBeTrue()
    expect(listedProjects(userDataRoot, "dev")).toEqual([])
  })

  it("retries only unreadable shared entries and keeps each lane's choices across the retry", async () => {
    const { userDataRoot, firstProject, secondProject, folder } = fixture()
    const first = openProject(userDataRoot, firstProject)
    const second = openProject(userDataRoot, secondProject)
    changeProject(userDataRoot, first.id, (record) => ({ ...record, lastAttachedAt: 10 }))
    changeProject(userDataRoot, second.id, (record) => ({ ...record, lastAttachedAt: 20 }))
    const never = openProject(userDataRoot, folder("never"))
    const file = join(projectsDir(userDataRoot), first.id, "project.json")
    const other = join(projectsDir(userDataRoot), never.id, "project.json")
    const original = fs.readFileSync(file)
    const unlisted = fs.readFileSync(other)
    writeFileSync(file, "{")
    writeFileSync(other, "{")
    const installed = registry(userDataRoot)
    expect(installed.list()).toMatchObject([{ id: second.id }])
    installed.forget(second.id)
    await installed.dispose()

    writeFileSync(other, unlisted)
    changeProject(userDataRoot, never.id, (record) => ({ ...record, lastAttachedAt: 25 }))
    const late = openProject(userDataRoot, folder("late"))
    changeProject(userDataRoot, late.id, (record) => ({ ...record, lastAttachedAt: 30 }))
    expect(listedProjects(userDataRoot)).toEqual([])
    writeFileSync(file, original)
    expect(listedProjects(userDataRoot)).toMatchObject([{ id: first.id, lastAttachedAt: 10 }])
    expect(listedProjects(userDataRoot, "dev").map(({ id }) => id)).toEqual([second.id, first.id])
    expect(existsSync(join(dirname(file), "project-lists"))).toBeFalse()

    const recovered = registry(userDataRoot)
    expect(recovered.list()).toMatchObject([{ id: first.id, lastAttachedAt: 10 }])
    recovered.forget(first.id)
    changeProject(userDataRoot, first.id, (record) => ({ ...record, lastAttachedAt: 40 }))
    expect(registry(userDataRoot).list()).toEqual([])
    expect(registry(userDataRoot, undefined, "dev").list()).toMatchObject([{ id: first.id, lastAttachedAt: 10 }, { id: second.id, lastAttachedAt: 20 }])
  })

  it("does not import new shared registrations after the first conversion, even from an empty list", () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const dev = registry(userDataRoot, () => 100, "dev")
    const { id } = openProject(userDataRoot, firstProject)
    changeProject(userDataRoot, id, (record) => ({ ...record, lastAttachedAt: 50 }))

    expect(listedProjects(userDataRoot, "dev")).toEqual([])
    expect(existsSync(join(projectsDir(userDataRoot), id, "project-lists"))).toBeFalse()
    dev.reload([id])
    expect(dev.entry(id).root).toBe(firstProject)
    expect(dev.entry(id).colorSlot).toBeUndefined()
    expect(dev.list()).toEqual([])

    // The next service also sees a legacy registration that no live reader has taken up.
    const later = openProject(userDataRoot, secondProject)
    changeProject(userDataRoot, later.id, (record) => ({ ...record, lastAttachedAt: 60 }))
    expect(registry(userDataRoot, undefined, "dev").list()).toEqual([])

    dev.register(id)
    expect(dev.read(id)?.colorSlot).toBe(0)
    expect(listedProjects(userDataRoot, "dev")).toMatchObject([{ id, lastAttachedAt: 100 }])
    expect(listedProjects(userDataRoot, "installed")).toEqual([])
  })

  it("takes over the records that another process changed, and tells a watcher those projects alone", async () => {
    const { root, userDataRoot, firstProject, secondProject } = fixture()
    // The integration test of this owner proves which names the operating system gives.
    const heard: ProjectId[] = []
    let report: fs.WatchListener<string> = () => {}
    const changed = async (name: string | null, heardThen: number): Promise<void> => {
      report("rename", name)
      while (heard.length < heardThen) await Bun.sleep(1)
    }
    const { watch } = fs
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: watch's overloads place the listener by their options, which one scripted function cannot state
    using watching = spyOn(fs, "watch").mockImplementationOnce(((directory: string, listener: fs.WatchListener<string>) => {
      report = listener
      return watch(directory, () => {})
    }) as typeof fs.watch)
    const here = registry(userDataRoot, () => 10)
    expect(watching).toHaveBeenCalledTimes(1)
    const there = registry(userDataRoot, () => 90_000)
    const unwatch = here.watch((id) => { heard.push(id) })

    const first = there.record({ projectRoot: firstProject, label: "First" })
    const second = there.record({ projectRoot: secondProject, label: "Second" })
    // The system can report a change without a name.
    await changed(null, 2)
    expect(here.list()).toEqual([first, second].toSorted((left, right) => left.id < right.id ? -1 : 1))
    expect(heard).toEqual([first.id, second.id])

    there.forget(second.id)
    renameSync(firstProject, join(root, "renamed"))
    expect(there.open(join(root, "renamed")).id).toBe(first.id)
    await changed(".changes", 4)
    expect(here.isAt(first.id, join(root, "renamed"))).toBeTrue()
    expect(here.list()).toEqual([{ ...first, projectRoot: join(root, "renamed") }])
    expect(heard.slice(2)).toEqual([second.id, first.id])

    // A person removed the entry by hand.
    rmSync(join(projectsDir(userDataRoot), first.id), { recursive: true })
    await changed(first.id, 5)
    expect(here.list()).toEqual([])
    expect(heard.slice(4)).toEqual([first.id])
    unwatch()
  })

  it.each([2, 40])("sees each record that another process made or changed while the watch reports nothing, and looks at no other of %d", async (count) => {
    const { userDataRoot, folder } = fixture()
    const { watch } = fs
    // Both processes share these spies. The writer must not reload its own
    // earlier registrations while we count the reader's work.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: watch's overloads place the listener by their options, which one scripted function cannot state
    using _silent = spyOn(fs, "watch").mockImplementation(((directory: string) => watch(directory, () => {})) as typeof fs.watch)
    const there = registry(userDataRoot, () => 90_000)
    const known = Array.from({ length: count }, (_, index) => there.record({ projectRoot: folder(`p${index}`), label: `p${index}` }).id)
    const here = createAccountProjectRegistry({ ...accountAt(userDataRoot), revalidateMs: 1 })
    registries.push(here)
    const heard: ProjectId[] = []
    here.watch((id) => { heard.push(id) })
    const until = async (seen: () => boolean) => { for (let turn = 0; turn < 400 && !seen(); turn += 1) await Bun.sleep(2) }

    const third = there.record({ projectRoot: folder("third"), label: "Third" })
    await until(() => here.read(third.id) !== undefined)
    expect(here.read(third.id)).toEqual(third)

    there.forget(known[0]!)
    // Stop the writer before counting reads. Its watch can still have the setup batch queued.
    const closing = there.dispose()
    using reads = spyOn(fs, "readFileSync")
    using stats = spyOn(fsPromises, "stat")
    using syncStats = spyOn(fs, "statSync")
    using listings = spyOn(fs, "readdirSync")
    using asyncListings = spyOn(fsPromises, "readdir")
    await closing
    await until(() => heard.length === 2)
    expect(heard).toEqual([third.id, known[0]!])
    const records = [reads, stats, syncStats].flatMap((spy) => spy.mock.calls.map(([path]) => String(path))).filter((path) => path.endsWith("project.json"))
    expect(records).toEqual([join(projectsDir(userDataRoot), known[0]!, "project.json")])
    expect([...listings.mock.calls, ...asyncListings.mock.calls].map(([path]) => String(path))).toEqual([join(projectsDir(userDataRoot), known[0]!, "project-lists", known[0]!)])
    expect(here.read(known[0]!)).toBeUndefined()
  })

  it.each([2, 40])("the change of one record reads one record, and the list reads none, with %d projects", async (count) => {
    const { userDataRoot, folder } = fixture()
    const projects = registry(userDataRoot)
    const ids = Array.from({ length: count }, (_, index) => projects.record({ projectRoot: folder(`p${index}`), label: `p${index}` }).id)
    const heard: ProjectId[] = []
    projects.watch((id) => { heard.push(id) })
    using reads = spyOn(fs, "readFileSync")
    using listings = spyOn(fs, "readdirSync")
    const records = () => [...reads.mock.calls, ...listings.mock.calls].filter(([path]) => String(path).startsWith(projectsDir(userDataRoot))).length

    expect(projects.list()).toHaveLength(count)
    expect(ids.every((id) => projects.listedIn(id, "installed") && !projects.listedIn(id, "dev"))).toBeTrue()
    expect(records()).toBe(0)
    projects.forget(ids[1]!)
    expect(records()).toBe(1)
    expect(heard).toEqual([ids[1]!])
  })

  it("an open keeps the last use of a known project, and an attach moves it at most once a minute", () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    let timestamp = 1_000
    const projects = registry(userDataRoot, () => timestamp)
    const lastUses = () => projects.list().map(({ label, lastAttachedAt }) => [label, lastAttachedAt])
    const first = projects.open(firstProject).id
    // An entry alone lists nothing: a headless run or a command can have made it.
    expect(lastUses()).toEqual([])

    projects.register(first)
    expect(lastUses()).toEqual([["first", 1_000]])
    timestamp += 3_600_000
    projects.register(first)
    expect(lastUses()).toEqual([["first", 1_000]])

    projects.recordUse(first)
    timestamp += 59_999
    projects.recordUse(first)
    expect(lastUses()).toEqual([["first", 3_601_000]])
    timestamp += 1
    projects.recordUse(first)
    expect(lastUses()).toEqual([["first", 3_661_000]])

    // Only an open makes a project known, also one that was forgotten while it is open.
    projects.recordUse(projects.open(secondProject).id)
    projects.forget(first)
    projects.recordUse(first)
    expect(lastUses()).toEqual([])
    projects.register(first)
    expect(lastUses()).toEqual([["first", 3_661_000]])
  })

  it("finds a folder that was renamed in place again, under its own entry, and records the new path after the answer", async () => {
    const { root, userDataRoot, firstProject } = fixture()
    const projects = registry(userDataRoot, () => 5)
    const { id, address } = projects.record({ projectRoot: firstProject, label: "first" })
    projects.setProjectColor(id, 5)
    const heard: ProjectId[] = []
    projects.watch((changed) => { heard.push(changed) })
    renameSync(firstProject, join(root, "renamed"))
    const renamed = { id, address, projectRoot: join(root, "renamed"), label: "renamed", lastAttachedAt: 5, colorSlot: 5 }
    using reads = spyOn(fs, "readFileSync")

    expect(projects.list()).toEqual([renamed])
    expect(projects.read(id)).toEqual(renamed)
    expect(reads).not.toHaveBeenCalled()
    expect(heard).toEqual([])
    expect(recordedProject(userDataRoot, id)?.root).toBe(firstProject)

    await Bun.sleep(0)
    expect(recordedProject(userDataRoot, id)?.root).toBe(join(root, "renamed"))
    expect(heard).toEqual([id])
    expect(projects.list()).toEqual([renamed])
    expect(projects.directories(id)).toMatchObject({ projectRoot: join(root, "renamed"), executionCwd: join(root, "renamed"), userDataRoot })
    expect(projects.isAt(id, firstProject)).toBeFalse()
    expect(registry(userDataRoot).read(id)).toEqual(renamed)
  })

  it("names two folders that swapped their names, and one whose path another folder took, where each of them is", async () => {
    const { root, userDataRoot, folder, firstProject, secondProject } = fixture()
    const projects = registry(userDataRoot, () => 5)
    const [first, second, third] = [firstProject, secondProject, folder("third")].map((projectRoot) => projects.record({ projectRoot, label: projectRoot.slice(root.length + 1) }).id)
    renameSync(firstProject, join(root, "aside"))
    renameSync(secondProject, firstProject)
    renameSync(join(root, "aside"), secondProject)
    renameSync(join(root, "third"), join(root, "third-old"))
    folder("third")
    const places = new Map([[first!, secondProject], [second!, firstProject], [third!, join(root, "third-old")]])
    const listed = () => new Map(projects.list().map(({ id, projectRoot }) => [id, projectRoot]))

    // A process that serves nothing answers the same.
    expect(listedProjects(userDataRoot).map(({ root: at }) => at).toSorted()).toEqual([...places.values()].toSorted())
    expect(projects.isAt(first!, firstProject)).toBeFalse()
    expect(listed()).toEqual(places)
    await Bun.sleep(0)
    expect(listed()).toEqual(places)
    for (const [id, projectRoot] of places) {
      expect(projects.isAt(id, projectRoot)).toBeTrue()
      expect(projects.directories(id).projectRoot).toBe(projectRoot)
      expect(recordedProject(userDataRoot, id)).toMatchObject({ root: projectRoot })
      expect(recordedProject(userDataRoot, id)?.displaced).toBeUndefined()
    }
  })

  it("keeps a missing project's path and tells watchers when its folder returns without another open", async () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const projects = createAccountProjectRegistry({ ...accountAt(userDataRoot), revalidateMs: 1 })
    registries.push(projects)
    const first = projects.record({ projectRoot: firstProject, label: "first" })
    projects.record({ projectRoot: secondProject, label: "second" })
    const away = join(secondProject, "away")
    const heard: ProjectId[] = []
    projects.watch((id) => { heard.push(id) })

    renameSync(firstProject, away)
    expect(projects.read(first.id)).toBeUndefined()
    expect(projects.isAt(first.id, firstProject)).toBeTrue()
    using stats = spyOn(fs, "statSync")
    renameSync(away, firstProject)
    for (let turn = 0; turn < 100 && !heard.length; turn += 1) await Bun.sleep(2)
    expect(heard).toEqual([first.id])
    expect(stats.mock.calls.some(([path]) => path === secondProject)).toBeFalse()
    expect(projects.read(first.id)).toEqual(first)

    // Another reader can notice the return before the next check.
    renameSync(firstProject, away)
    expect(projects.read(first.id)).toBeUndefined()
    renameSync(away, firstProject)
    expect(projects.read(first.id)).toEqual(first)
    await Bun.sleep(0)
    expect(heard).toEqual([first.id, first.id])
  })

})


it("changes release metadata only for a current released row from the same lane", async () => {
  const { userDataRoot, firstProject } = fixture()
  const accounts = registry(userDataRoot)
  const id = accounts.open(firstProject).id
  const releases = accounts.projectReleases("dev")
  await releases.write(id, "waiting")
  const waiting = accounts.readProjectReleases("dev")[0]!
  const offer = { version: 1, state: "released", offer: 1 }
  expect(await accounts.swapProjectRelease("dev", waiting, offer)).toBeFalse()

  await releases.write(id, "released")
  await accounts.projectReleases("installed").write(id, "released")
  const released = accounts.readProjectReleases("dev")[0]!
  expect(await accounts.swapProjectRelease("dev", released, waiting.payload)).toBeFalse()
  expect(await accounts.swapProjectRelease("installed", released, offer)).toBeFalse()
  expect(await accounts.swapProjectRelease("dev", released, offer)).toBeTrue()
  expect(await accounts.swapProjectRelease("dev", released, released.payload)).toBeFalse()
  expect(accounts.readProjectReleases("dev")[0]?.payload).toEqual(offer)
  expect(releases.read(id, true)).toBe("released")
})

it("an unreadable release fences only that project and stays intact on open and release", async () => {
  const { userDataRoot, firstProject, secondProject } = fixture()
  const accounts = registry(userDataRoot)
  const first = accounts.open(firstProject).id
  const second = accounts.open(secondProject).id
  accounts.register(first)
  accounts.register(second)
  const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
  try {
    await store.putInFlight("serve:installed", "account.project_release", first, { version: 99 })
    const rows = store.readInFlight("serve:installed", "account.project_release")
    const service = createAccountService({
      selectDirectories: accounts.directories, isAt: accounts.isAt, recordTrustedAttach: accounts.register,
      releases: accounts.projectReleases("installed"),
      openProject: async () => ({ async dispose() {} }),
    })
    service.openAdmission()
    try {
      expect(accounts.list().filter(({ id }) => !service.released(id)).map(({ id }) => id)).toEqual([second])
      expect(service.released(first)).toBe(true)
      await service.open(second, "browser")
      await expect(service.open(first, "explicit open")).rejects.toThrow("Update Flywheel")
      await expect(service.release(first, "request")).rejects.toThrow("Update Flywheel")
      expect(store.readInFlight("serve:installed", "account.project_release")).toEqual(rows)
    } finally {
      await service.dispose()
    }
  } finally {
    store.close()
  }
})

describe("the handoff rows of v0.1.7", () => {
  it.each([
    ["unknown version", { version: 99 }],
    ["unrecognized field", { extra: true }],
    ["mismatched ID", { handoffId: "other" }],
    ["missing phone roots", { phoneAwakeRoots: undefined }],
    ["invalid timestamp", { requestedAt: "yesterday" }],
    ["invalid predecessor", { predecessorPid: 0 }],
  ] as const)("warns and preserves a handoff with %s", async (_label, change) => {
    const { userDataRoot, firstProject } = fixture()
    const accounts = registry(userDataRoot)
    const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
    using warn = spyOn(Log.create({ service: "account-project-registry" }), "warn")
    try {
      await store.putInFlight("serve:installed", "account.replacement_handoff", "h2", {
        version: 2, handoffId: "h2", requestedAt: 5, predecessorPid: 4242,
        projectRoots: [firstProject], phoneAwakeRoots: [], ...change,
      })
      const storedRows = store.readInFlight("serve:installed", "account.replacement_handoff")
      expect(storedRows).toHaveLength(1)

      expect(accounts.releasedHandoffs("installed")).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(store.readInFlight("serve:installed", "account.replacement_handoff")).toEqual(storedRows)
    } finally {
      store.close()
    }
  })
})
