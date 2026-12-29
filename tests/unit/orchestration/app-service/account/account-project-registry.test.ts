import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log"
import { canonicalDirectory } from "../../../../../src/infra/platform/files/directory-authorities"
import { accountEventStoreDbFile, claimProjectWebPort, projectWebTokenPath } from "../../../../../src/infra/platform/files/paths"
import { changeProject, openProject, projectsDir, recordedProject, type ProjectId } from "../../../../../src/infra/projects/project-records"
import { asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry"
import { createAccountService } from "../../../../../src/orchestration/app-service/account/account-service"
import { listedProjects } from "../../../../../src/orchestration/app-service/account/known/known-projects"
import { bring } from "../../../../../src/orchestration/app-service/place/data-files"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories"

type Registry = ReturnType<typeof createAccountProjectRegistry>
const temporaryDirectory = temporaryDirectories()
const registries: Registry[] = []

afterEach(async () => {
  await Promise.all(registries.splice(0).map((item) => item.dispose()))
})

function fixture() {
  const root = canonicalDirectory(temporaryDirectory("flywheel-account-projects-"), "test directory")
  const folder = (name: string): string => {
    const path = join(root, name)
    mkdirSync(path)
    return path
  }
  return { root, userDataRoot: join(root, "account"), folder, firstProject: folder("first"), secondProject: folder("second") }
}

/** The registry of one service. A second one in a test stands for another process: they share only the disk. */
function registry(userDataRoot: string, now?: () => number, lane?: "installed" | "dev"): Registry {
  const value = createAccountProjectRegistry({ ...accountAt(userDataRoot), now, lane })
  registries.push(value)
  return value
}

type FormerProject = { readonly root: string; readonly label: string; readonly at: number }

/** An account as v0.1.7 keeps it: the facts of its list, its wakes, and the key files of its pages. */
function writtenByV017(userDataRoot: string) {
  const inStore = async <A>(use: (store: ReturnType<typeof createSqliteEventStore>) => A | Promise<A>): Promise<A> => {
    const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
    try { return await use(store) } finally { store.close() }
  }
  const append = (payload: Readonly<Partial<{ status: string; projectRoot: string; id: string; label: string; lastAttachedAt: number }>>) => inStore((store) => asAsyncEventWriter(store).append({
    aggregateId: "account-project-registry", type: "account.project.registration.updated", version: 1, timestamp: 1, actor: "system", sessionId: "account", payload,
  }))
  const keys = new Set<string>()
  return {
    append,
    async use({ root, label, at }: FormerProject) {
      await append({ status: "known", projectRoot: root, id: `id-of-${label}`, label, lastAttachedAt: at })
      await inStore((store) => store.putInFlight("serve:installed", "account.capacity_wake", root, { version: 1, projectRoot: root, at: at + 1_000 }))
      const key = projectWebTokenPath(userDataRoot, root)
      mkdirSync(dirname(key), { recursive: true })
      fs.writeFileSync(key, `key-of-${label}\n`, { mode: 0o600 })
      keys.add(key)
    },
    /** Everything that v0.1.7 reads for its list, its links, its phone entries, and its wakes. */
    snapshot: () => inStore((store) => ({
      facts: store.read({ aggregateId: "account-project-registry", types: ["account.project.registration.updated"] }),
      wakes: store.readInFlight("serve:installed", "account.capacity_wake"),
      keys: [...keys].map((key) => fs.readFileSync(key, "utf8")),
    })),
  }
}

describe("account project registry", () => {
  it("lists one entry for each opened folder, and keeps the entry of a folder that is gone or forgotten", () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    let timestamp = 10
    const projects = registry(userDataRoot, () => timestamp)

    const first = projects.record({ projectRoot: `${firstProject}/.`, label: "First" })
    timestamp = 20
    const updated = projects.record({ projectRoot: firstProject, label: "Renamed" })
    const second = projects.record({ projectRoot: secondProject, label: "Second" })

    expect(updated).toEqual({ id: first.id, projectRoot: firstProject, label: "Renamed", lastAttachedAt: 20, address: first.address })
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
    expect(dev.list()).toEqual([])

    // The next service also sees a legacy registration that no live reader has taken up.
    const later = openProject(userDataRoot, secondProject)
    changeProject(userDataRoot, later.id, (record) => ({ ...record, lastAttachedAt: 60 }))
    expect(registry(userDataRoot, undefined, "dev").list()).toEqual([])

    dev.register(id)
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
    const there = registry(userDataRoot, () => 90_000)
    const known = Array.from({ length: count }, (_, index) => there.record({ projectRoot: folder(`p${index}`), label: `p${index}` }).id)
    const { watch } = fs
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: watch's overloads place the listener by their options, which one scripted function cannot state
    using _silent = spyOn(fs, "watch").mockImplementationOnce(((directory: string) => watch(directory, () => {})) as typeof fs.watch)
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
    const heard: ProjectId[] = []
    projects.watch((changed) => { heard.push(changed) })
    renameSync(firstProject, join(root, "renamed"))
    const renamed = { id, address, projectRoot: join(root, "renamed"), label: "renamed", lastAttachedAt: 5 }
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

  it("rejects malformed facts of the former list", async () => {
    const { userDataRoot, firstProject } = fixture()
    await writtenByV017(userDataRoot).append({ projectRoot: firstProject, status: "known" })
    expect(() => createAccountProjectRegistry(accountAt(userDataRoot))).toThrow("Missing key")
  })
  it.each([
    ["a file that is empty", (file: string) => { writeFileSync(file, "") }],
    ["a database without a table", (file: string) => {
      const db = new Database(file)
      db.exec("pragma journal_mode = wal")
      db.close()
    }],
  ])("starts on the account store of a first start that was cut: %s", (_what, leave) => {
    const { userDataRoot, firstProject } = fixture()
    const store = accountEventStoreDbFile(userDataRoot)
    mkdirSync(dirname(store), { recursive: true })
    leave(store)
    const projects = registry(userDataRoot)
    projects.record({ projectRoot: firstProject, label: "first" })
    expect(projects.list().map(({ label }) => label)).toEqual(["first"])
  })
})

describe("an account that v0.1.7 wrote", () => {
  it("gets an entry for each project whose folder exists, with its id, label, last use, port, and key", async () => {
    const { root, userDataRoot, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: secondProject, label: "Second", at: 20 })
    await former.use({ root: firstProject, label: "First", at: 10 })
    await former.use({ root: join(root, "gone"), label: "gone", at: 30 })
    const before = await former.snapshot()
    // A command of this release lists them before any service of it ran, and writes nothing.
    expect(listedProjects(userDataRoot).map(({ root: at, label }) => [at, label])).toEqual([[secondProject, "Second"], [firstProject, "First"]])
    expect(existsSync(projectsDir(userDataRoot))).toBeFalse()

    const projects = registry(userDataRoot)

    const secondPort = claimProjectWebPort(secondProject, new Set())
    const byLabel = new Map(projects.list().map((project) => [project.label, project]))
    expect([...byLabel.keys()].toSorted()).toEqual(["First", "Second"])
    expect(byLabel.get("Second")).toMatchObject({ projectRoot: secondProject, lastAttachedAt: 20, address: { name: secondProject, port: secondPort } })
    expect(byLabel.get("First")).toMatchObject({ projectRoot: firstProject, lastAttachedAt: 10, address: { name: firstProject, port: claimProjectWebPort(firstProject, new Set([secondPort])) } })
    expect(projects.entry(byLabel.get("First")!.id).formerId).toBe("id-of-First")
    expect(listedProjects(userDataRoot, "dev").map(({ lastAttachedAt }) => lastAttachedAt)).toEqual([20, 10])
    expect((await projects.capacityWakes("installed")).toSorted((left, right) => left.at - right.at)).toEqual([
      { project: byLabel.get("First")!.id, at: 1_010 }, { project: byLabel.get("Second")!.id, at: 1_020 },
    ])
    expect(await former.snapshot()).toEqual(before)
  })

  it("is left as it was by everything that this release does, so v0.1.7 starts again with its own list, links, and wakes", async () => {
    const { root, userDataRoot, folder, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "first", at: 10 })
    await former.use({ root: secondProject, label: "second", at: 20 })
    const before = await former.snapshot()

    const projects = registry(userDataRoot)
    const [first, second] = [projects.open(firstProject).id, projects.open(secondProject).id]
    for (const { project, at } of await projects.capacityWakes("installed")) await projects.recordCapacityWake("installed", project, at + 5)
    await projects.recordCapacityWake("installed", first, null)
    projects.recordUse(first)
    projects.forget(second)
    projects.record({ projectRoot: folder("third"), label: "third" })
    renameSync(firstProject, join(root, "renamed"))
    projects.register(projects.open(join(root, "renamed")).id)

    expect(await former.snapshot()).toEqual(before)
    // A wake that this release retired does not come back from the former row.
    expect(await projects.capacityWakes("installed")).toEqual([{ project: second, at: 1_025 }])
  })

  it("is read once: what v0.1.7 lists after a way back changes no list of this release until it opens the project", async () => {
    const { userDataRoot, folder, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "first", at: 10 })
    await former.use({ root: secondProject, label: "second", at: 20 })
    const trial = registry(userDataRoot, () => 1_000)
    trial.forget(trial.open(firstProject).id)
    await trial.dispose()

    const third = folder("third")
    await former.use({ root: firstProject, label: "first", at: 5_000 })
    await former.use({ root: third, label: "third", at: 6_000 })
    const before = await former.snapshot()

    const projects = registry(userDataRoot, () => 7_000)
    expect(projects.list().map(({ label, lastAttachedAt }) => [label, lastAttachedAt])).toEqual([["second", 20]])
    expect(listedProjects(userDataRoot).map(({ label }) => label)).toEqual(["second"])
    projects.register(projects.open(third).id)
    expect(projects.list().map(({ label }) => label).toSorted()).toEqual(["second", "third"])
    expect(await former.snapshot()).toEqual(before)
  })

  it.each(["entry", "record", "entry then open", "record then open", "record still blocked"])("recovers a failed former list conversion: %s", async (cut) => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "first", at: 10 })
    await former.use({ root: secondProject, label: "second", at: 20 })
    const rename = fs.renameSync
    let refused = false
    let failing: Registry
    {
      using _refusing = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (cut.startsWith("entry") ? basename(String(to)).startsWith("first-") : basename(String(to)) === "project.json" && basename(dirname(String(to))).startsWith("first-")) {
          refused = true
          throw Object.assign(new Error("read-only"), { code: "EROFS" })
        }
        rename(from, to)
      })
      failing = registry(userDataRoot)
      expect(failing.list().map(({ label }) => label)).toEqual(["second"])
      failing.forget(failing.list()[0]!.id)
      if (cut === "record still blocked") failing.register(failing.open(firstProject).id)
    }
    expect(refused).toBeTrue()
    // The cut entry left nothing, neither at its name nor beside it.
    if (cut.startsWith("entry")) expect(fs.readdirSync(projectsDir(userDataRoot)).filter((name) => name.includes("first-"))).toEqual([])
    if (cut.endsWith("then open")) failing.register(failing.open(firstProject).id)
    await failing.dispose()
    expect(listedProjects(userDataRoot).map(({ label }) => label)).toEqual(["first"])

    expect(registry(userDataRoot).list().map(({ label }) => label)).toEqual(["first"])
    expect(registry(userDataRoot, undefined, "dev").list().map(({ lastAttachedAt }) => lastAttachedAt)).toEqual([10, 20])
  })

  it("keeps the ports of its pages when projects that were opened before the first service have them", async () => {
    const { userDataRoot, folder, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "first", at: 10 })
    await former.use({ root: secondProject, label: "second", at: 20 })
    const firstPort = claimProjectWebPort(firstProject, new Set())
    const ports = [firstPort, claimProjectWebPort(secondProject, new Set([firstPort]))]
    // Few paths prefer one port, so the test gives the newcomers the ports that such paths would have.
    const newcomers = ports.map((port, index) => {
      const { id } = openProject(userDataRoot, folder(`new-${index}`))
      changeProject(userDataRoot, id, (record) => ({ ...record, address: { ...record.address, port } }))
      return id
    })

    const projects = registry(userDataRoot)

    expect(new Map(projects.list().map(({ label, address }) => [label, address.port]))).toEqual(new Map([["first", ports[0]!], ["second", ports[1]!]]))
    expect(new Set([...ports, ...newcomers.map((id) => projects.entry(id).address.port)]).size).toBe(4)
  })

  it("keeps the addresses of its projects when a terminal opened one of them before the first service", async () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "First", at: 10 })
    await former.use({ root: secondProject, label: "Second", at: 20 })
    const opened = openProject(userDataRoot, firstProject)

    const projects = registry(userDataRoot)

    expect(projects.read(opened.id)).toMatchObject({ label: "First", lastAttachedAt: 10, address: { name: firstProject, port: claimProjectWebPort(firstProject, new Set()) } })
    expect(projects.list()).toHaveLength(2)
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
