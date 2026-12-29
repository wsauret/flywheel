import { describe, expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import { accountEventStoreDbFile, claimProjectWebPort, projectWebTokenPath } from "../../../../../src/infra/platform/files/paths"
import { changeProject, openProject, projectsDir } from "../../../../../src/infra/projects/project-records"
import { asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry"
import { listedProjects } from "../../../../../src/orchestration/app-service/account/known/known-projects"
import { accountAt } from "../../../../helpers/directories"
import { write } from "../place/_place-fixture"
import { projectRegistryFixtures, type Registry } from "./account-project-registry-fixture"

const { fixture, registry } = projectRegistryFixtures()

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

describe("an account that v0.1.7 wrote", () => {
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

  it("keeps removed projects with their own store off both lists, also when the conversion runs again", async () => {
    const { root, userDataRoot, firstProject, secondProject, folder } = fixture()
    const former = writtenByV017(userDataRoot)
    const empty = folder("empty")
    const store = (project: string) => join(project, ".flywheel", "flywheel.sqlite")
    write(store(empty), "x".repeat(4096))
    await former.use({ root: firstProject, label: "Old label", at: 10 })
    for (const projectRoot of [firstProject, secondProject, empty, folder("unused"), join(root, "gone")]) {
      await former.append({ status: "forgotten", projectRoot, id: basename(projectRoot) })
    }
    await former.use({ root: secondProject, label: "Second", at: 20 })
    expect(listedProjects(userDataRoot).map((project) => project.root)).toEqual([secondProject])
    const first = registry(userDataRoot)
    const known = first.list()[0]!
    first.setProjectColor(known.id, 4)
    await first.dispose()
    // A previous conversion left the removed project without a record. Its preferred port is in use now.
    const port = claimProjectWebPort(firstProject, new Set())
    const before = changeProject(userDataRoot, known.id, (record) => ({ ...record, address: { ...record.address, port } }))
    write(store(firstProject), "x".repeat(8192))
    rmSync(join(projectsDir(userDataRoot), ".former-list-taken"))
    const projects = registry(userDataRoot)
    expect(projects.ids()).toHaveLength(2)
    expect(projects.entry(known.id)).toEqual(before!)
    const id = projects.ids().find((other) => other !== known.id)!
    const removed = projects.entry(id)
    expect(removed).toMatchObject({ root: firstProject, label: "first", formerId: "first", forgottenAt: 1 })
    expect(removed.address.port).not.toBe(port)
    expect(removed.lastAttachedAt).toBeUndefined()
    expect(removed.colorSlot).toBeUndefined()
    expect<string>(projects.folders(id).stateDir).toBe(join(firstProject, ".flywheel"))
    expect(projects.listedIn(id, "installed")).toBeFalse()
    expect(projects.listedIn(id, "dev")).toBeFalse()
    projects.register(id)
    expect(projects.read(id)?.colorSlot).toBeDefined()
    expect(projects.listedIn(id, "dev")).toBeFalse()
  })

  it("gets an entry for each project whose folder exists, with its id, label, last use, port, and key", async () => {
    const { root, userDataRoot, firstProject, secondProject } = fixture()
    const former = writtenByV017(userDataRoot)
    await former.use({ root: firstProject, label: "First", at: 10 })
    await former.use({ root: secondProject, label: "Second", at: 20 })
    await former.use({ root: join(root, "gone"), label: "gone", at: 30 })
    const before = await former.snapshot()
    // A command of this release lists them before any service of it ran, and writes nothing.
    expect(listedProjects(userDataRoot).map(({ root: at, label }) => [at, label])).toEqual([[secondProject, "Second"], [firstProject, "First"]])
    expect(existsSync(projectsDir(userDataRoot))).toBeFalse()

    const projects = registry(userDataRoot)

    const secondPort = claimProjectWebPort(secondProject, new Set())
    const byLabel = new Map(projects.list().map((project) => [project.label, project]))
    expect([...byLabel.keys()].toSorted()).toEqual(["First", "Second"])
    expect(byLabel.get("Second")?.colorSlot).toBe(0)
    expect(byLabel.get("First")?.colorSlot).toBe(1)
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
