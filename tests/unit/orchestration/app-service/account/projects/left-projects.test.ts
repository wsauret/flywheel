import { expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ServeLane } from "../../../../../../src/infra/platform/cli-subprocess.js"
import { canonicalPathWithMissingTail } from "../../../../../../src/infra/platform/files/canonical-path.js"
import { accountProjectDirectories } from "../../../../../../src/infra/platform/files/directory-authorities.js"
import { accountEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createAccountProjectRegistry, type AccountProjectRegistry, type ReleasedHandoffStore } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { findLeftProjects } from "../../../../../../src/orchestration/app-service/account/projects/left-projects.js"
import { claimProjectServing } from "../../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import { accountAt, accountOfEarlierRelease, temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { addChat, Cut, cutAt, machine } from "../../place/_place-fixture.js"

const directory = temporaryDirectories()

async function leaveOpen(projectRoot: string, lane: ServeLane, left: { readonly awakeForPhone?: true } = {}): Promise<void> {
  const claim = await claimProjectServing(projectFolders(projectRoot), lane)
  claim.leave(left)
  claim.release()
}

async function discover(lane: ServeLane, registry: Pick<AccountProjectRegistry, "ids" | "open" | "entry" | "folders"> & ReleasedHandoffStore) {
  const found: Array<{ projectRoot: string; awake: boolean }> = []
  await findLeftProjects({
    lane, registry, signal: new AbortController().signal,
    found: (id, left) => found.push({ projectRoot: registry.entry(id).root, awake: left.awakeForPhone === true }),
  })
  return found
}

test("the start scan reports open projects, including hidden ones, of its own lane and carries the phone hold", async () => {
  const root = directory("fw-left-projects-")
  const registry = createAccountProjectRegistry(accountOfEarlierRelease(join(root, "account")))
  try {
    const register = (label: string): string => {
      const projectRoot = join(root, label)
      mkdirSync(projectRoot)
      return registry.record({ projectRoot, label }).projectRoot
    }
    const [held, dev, closed, neverOpened] = [register("held"), register("dev"), register("closed"), register("new")] as const
    await leaveOpen(held, "installed", { awakeForPhone: true })
    registry.forget(registry.open(held).id)
    await leaveOpen(dev, "dev")
    await leaveOpen(join(root, "not-registered"), "installed")
    const clean = await claimProjectServing(projectFolders(closed), "installed")
    clean.leave(undefined)
    clean.release()

    expect(await discover("installed", registry)).toEqual([{ projectRoot: held, awake: true }])
    expect(await discover("dev", registry)).toEqual([{ projectRoot: dev, awake: false }])
    expect(existsSync(join(neverOpened, ".flywheel"))).toBe(false)
  } finally {
    await registry.dispose()
  }
})

// A move brings the marker of the open project after the stub, and names the entry's store last.
test.each(["others", "name"])("the start scan finds a project whose move was cut before the step %s", async (step) => {
  const project = machine(directory("fw-left-cut-move-"))
  await addChat(accountProjectDirectories(accountAt(project.userDataRoot), project.root), "cut", project.root)
  await leaveOpen(project.root, "installed", { awakeForPhone: true })
  project.choose()
  await expect(project.settle({ step: cutAt(step) })).rejects.toThrow(Cut)

  const registry = createAccountProjectRegistry(accountAt(project.userDataRoot))
  try {
    registry.record({ projectRoot: project.root, label: "app" })
    expect(await discover("installed", registry)).toEqual([{ projectRoot: project.root, awake: true }])
    expect(await discover("dev", registry)).toEqual([])
  } finally {
    await registry.dispose()
  }
})

test("a client that attaches during the start scan is served before the scan ends", async () => {
  const root = directory("fw-left-turns-")
  const registry = createAccountProjectRegistry(accountOfEarlierRelease(join(root, "account")))
  try {
    const labels = ["a", "b", "c", "d", "e"]
    for (const label of labels) {
      const projectRoot = join(root, label)
      mkdirSync(projectRoot)
      registry.record({ projectRoot, label })
      await leaveOpen(projectRoot, "installed")
    }
    let found = 0
    let foundAtAttach: number | undefined
    await findLeftProjects({
      lane: "installed", registry, signal: new AbortController().signal,
      found: () => {
        found += 1
        if (found === 1) setImmediate(() => { foundAtAttach = found })
      },
    })
    expect(found).toBe(labels.length)
    expect(foundAtAttach).toBeLessThan(labels.length)
  } finally {
    await registry.dispose()
  }
})

test("the winning opener gets the inherited phone hold without discovery waiting for its executor", async () => {
  const root = canonicalPathWithMissingTail(directory("fw-left-owned-"))
  const registry = createAccountProjectRegistry(accountOfEarlierRelease(join(root, "account")))
  const projectRoot = join(root, "project")
  await leaveOpen(projectRoot, "installed", { awakeForPhone: true })
  registry.record({ projectRoot, label: "project" })
  const claim = await claimProjectServing(projectFolders(projectRoot), "installed")
  const executor = join(projectRoot, ".flywheel", `project-serving.installed.lock.shared.${crypto.randomUUID()}`)
  const signal = new AbortController()
  const found: string[] = []
  writeFileSync(executor, JSON.stringify({ pid: process.ppid, owner: "current-executor" }))
  const scan = findLeftProjects({
    lane: "installed", registry, signal: signal.signal,
    found: (id) => found.push(registry.entry(id).root),
  })
  try {
    // The executor holds the project until this test ends, so a scan that waited for it would never finish.
    await scan
    expect(found).toEqual([projectRoot])
    expect(claim).toMatchObject({ continues: true, awakeForPhone: true })
  } finally {
    signal.abort()
    rmSync(executor, { force: true })
    claim.release()
    await scan
    await registry.dispose()
  }
})

test("the start scan converts a v0.1.7 handoff before retiring it, without overwriting newer markers or recreating a deleted project", async () => {
  const root = canonicalPathWithMissingTail(directory("fw-released-handoff-"))
  const userDataRoot = join(root, "account")
  const registry = createAccountProjectRegistry(accountOfEarlierRelease(userDataRoot))
  try {
    const legacy = join(root, "legacy")
    const newer = join(root, "newer")
    const deleted = join(root, "deleted")
    // v0.1.7 served this project before it wrote its handoff row.
    mkdirSync(join(legacy, ".flywheel"), { recursive: true })
    registry.record({ projectRoot: legacy, label: "legacy" })
    await leaveOpen(newer, "dev", { awakeForPhone: true })
    registry.record({ projectRoot: newer, label: "newer" })
    const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
    try {
      await store.putInFlight("serve:installed", "account.replacement_handoff", "h1", {
        version: 2, handoffId: "h1", requestedAt: 5, predecessorPid: process.ppid,
        projectRoots: [legacy, newer, deleted], phoneAwakeRoots: [legacy],
      })

      expect(await discover("dev", registry)).toEqual([{ projectRoot: newer, awake: true }])
      expect(store.readInFlight("serve:installed", "account.replacement_handoff")).toHaveLength(1)
      expect(await discover("installed", registry)).toEqual([{ projectRoot: legacy, awake: true }])
      expect(store.readInFlight("serve:installed", "account.replacement_handoff")).toEqual([])
      // If the successor exits before opening the project, its next start still finds it.
      expect(await discover("installed", registry)).toEqual([{ projectRoot: legacy, awake: true }])
      expect(await discover("dev", registry)).toEqual([{ projectRoot: newer, awake: true }])
      expect(existsSync(deleted)).toBe(false)
    } finally {
      store.close()
    }
  } finally {
    await registry.dispose()
  }
})

test("the start scan takes the final v0.1.7 handoff after a live predecessor releases its project", async () => {
  const root = canonicalPathWithMissingTail(directory("fw-released-predecessor-"))
  const userDataRoot = join(root, "account")
  const registry = createAccountProjectRegistry(accountOfEarlierRelease(userDataRoot))
  const closing = join(root, "closing")
  const joined = join(root, "joined")
  const holder = join(closing, ".flywheel", `project-serving.installed.lock.shared.${crypto.randomUUID()}`)
  const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
  const row = { version: 2, handoffId: "h1", requestedAt: 5, predecessorPid: process.ppid, projectRoots: [closing], phoneAwakeRoots: [] }
  let scan: ReturnType<typeof discover> | undefined
  try {
    mkdirSync(join(closing, ".flywheel"), { recursive: true })
    mkdirSync(join(joined, ".flywheel"), { recursive: true })
    writeFileSync(holder, JSON.stringify({ pid: process.ppid, owner: "predecessor" }))
    await store.putInFlight("serve:installed", "account.replacement_handoff", "h1", row)

    scan = discover("installed", registry)
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(existsSync(join(closing, ".flywheel", "project-serving.open"))).toBe(false)
    expect(store.readInFlight("serve:installed", "account.replacement_handoff")).toHaveLength(1)

    await store.putInFlight("serve:installed", "account.replacement_handoff", "h1", { ...row, projectRoots: [joined] })
    rmSync(holder)
    expect(await scan).toEqual([{ projectRoot: joined, awake: false }])
    expect(existsSync(join(closing, ".flywheel", "project-serving.open"))).toBe(false)
  } finally {
    rmSync(holder, { force: true })
    await scan
    store.close()
    await registry.dispose()
  }
})
