import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"

import type { OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import type { StartupDirectories } from "../../../../../../src/infra/platform/files/directory-authorities.js"
import type { DeviceOf } from "../../../../../../src/infra/projects/project-place.js"
import { changeProject, type ProjectId } from "../../../../../../src/infra/projects/project-records.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createAccountProjectRegistry } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import type { ProjectSlot } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { createAccountProjectRows } from "../../../../../../src/orchestration/app-service/account/project-management/account-project-rows.js"
import { createProjectNumbers } from "../../../../../../src/orchestration/app-service/account/project-management/project-numbers.js"
import { createProjectStates } from "../../../../../../src/orchestration/app-service/account/known/project-states.js"
import { measureProjects } from "../../../../../../src/orchestration/app-service/background/project-measure.js"
import { settleProjectPlace } from "../../../../../../src/orchestration/app-service/place/settle-project-place.js"
import type { ListedChatsOptions } from "../../../../../../src/orchestration/app-service/projections/catalog/listed-chats.js"
import { prepareWorkspaceState } from "../../../../../../src/orchestration/workspace-state/workspace-state.js"
import type { AccountFeedChat } from "../../../../../../src/protocol/rpc/account-feed.js"
import { type AccountProjectLine, createAccountProjectLineReader } from "../../../../../../src/protocol/rpc/account-projects.js"
import { accountAt, temporaryDirectories } from "../../../../../helpers/directories.js"
import { addChat, machine, write } from "../../place/_place-fixture.js"

const temporaryDirectory = temporaryDirectories()

/** An open project whose chats the test names. */
class OpenProject {
  readonly chats = new Set<string>(["open one", "open two"])
  followers = 0
  constructor(readonly loaded: Promise<void> = Promise.resolve()) {}
  #changed: ListedChatsOptions["changed"] = () => {}
  follow({ changed }: ListedChatsOptions) {
    this.followers += 1
    this.#changed = changed
    const row = (id: string): AccountFeedChat => ({ id, title: id, lastActiveAt: 1, active: false, working: false, unread: false })
    return { load: () => this.loaded, rows: () => [...this.chats].map(row), row: (id: string) => this.chats.has(id) ? row(id) : undefined, touch() {}, position: () => 0, release: () => { this.followers -= 1 } }
  }
  change(id: string): void { this.#changed(new Set([id])) }
  async dispose(): Promise<void> {}
}

interface ViewOptions {
  readonly choose?: boolean
  /** Whether an earlier release used the account. A new account starts its projects in the Flywheel folder. */
  readonly earlierRelease?: boolean
  readonly deviceOf?: DeviceOf
  /** Answers the Git commands of the numbers. */
  readonly git?: OwnedCommandRunner
}

async function view({ choose = true, earlierRelease = true, deviceOf, git }: ViewOptions = {}) {
  const account = machine(temporaryDirectory("flywheel-rows-"), { earlierRelease })
  const { userDataRoot, top, run } = account
  if (choose) account.choose()
  const cleanup = new AsyncDisposableStack()
  const registry = createAccountProjectRegistry(accountAt(userDataRoot))
  cleanup.defer(() => registry.dispose())
  const slots = new Map<ProjectId, ProjectSlot<OpenProject>>()
  const watchers = new Set<(id: ProjectId, slot: ProjectSlot<OpenProject> | undefined) => void>()
  const service = { project: (id: ProjectId) => slots.get(id), watch(listener: (id: ProjectId, slot: ProjectSlot<OpenProject> | undefined) => void) { watchers.add(listener); return () => { watchers.delete(listener) } } }
  const measured: string[] = []
  let jobs = 0
  /** The numbers wait until the test lets them come. */
  let measuring = Promise.resolve()
  const follow = (runtime: OpenProject, options: ListedChatsOptions) => runtime.follow(options)
  const numbers = createProjectNumbers<OpenProject>({
    userDataRoot, registry, service, follow, run: git ?? run,
    maintenance: { async measure(requests, tell, signal) {
      if (requests.length > 0) jobs += 1
      measured.push(...requests.map(({ id }) => id))
      await measuring
      await measureProjects(requests, signal, tell).catch(() => {})
    } },
  })
  const setSlot = (id: ProjectId, slot: ProjectSlot<OpenProject> | undefined): void => {
    if (slot === undefined) slots.delete(id)
    else slots.set(id, slot)
    for (const watcher of watchers) watcher(id, slot)
  }
  /** Opens the project's store in this process under `slot`, until the answered call closes it and sets the next slot. */
  const holdStore = ({ id, directories }: { readonly id: ProjectId; readonly directories: StartupDirectories }, slot: ProjectSlot<OpenProject>): (next?: ProjectSlot<OpenProject>) => void => {
    const { dbFile, generation } = prepareWorkspaceState(directories)
    const store = createSqliteEventStore(dbFile)
    // A store with a log cannot be read while its own process has it open.
    store.append({ aggregateId: "session:any", type: "test.note", version: 1, timestamp: 1, actor: "system", sessionId: "any", payload: {} })
    setSlot(id, slot)
    return (next) => {
      store.close()
      generation.release()
      setSlot(id, next)
    }
  }
  const rows = createAccountProjectRows<OpenProject>({ userDataRoot, registry, states: createProjectStates({ service: () => service, registry, forgotten() {} }), service, follow, numbers, ...(deviceOf === undefined ? {} : { deviceOf }) })
  return {
    account, registry, numbers, measured, watchers, top, userDataRoot, setSlot,
    jobs: () => jobs,
    holdNumbers() { const held = Promise.withResolvers<void>(); measuring = held.promise; return held.resolve },
    /** Begins to close the project, whose store this process has open until the answered call ends the close. */
    close(project: Parameters<typeof holdStore>[0]): () => void {
      const closed = Promise.withResolvers<void>()
      const end = holdStore(project, { state: "closing", closing: closed.promise })
      return () => { end(); closed.resolve() }
    },
    /** Begins to open the project, whose store this process has open until the answered call fails the open. */
    failingOpen(project: Parameters<typeof holdStore>[0]): () => void {
      const opened = Promise.withResolvers<OpenProject>()
      opened.promise.catch(() => {})
      const end = holdStore(project, { state: "opening", opening: opened.promise })
      const error = new Error("the open failed")
      return () => { end({ state: "failed", error }); opened.reject(error) }
    },
    async project(name: string, ...chats: string[]) {
      const root = join(top, name)
      fs.mkdirSync(root, { recursive: true })
      const opened = registry.open(root)
      const place = await settleProjectPlace(accountAt(userDataRoot), opened, { run, buildProven: async () => true, ...(deviceOf === undefined ? {} : { deviceOf }) })
      for (const chat of chats) await addChat(place, chat, root)
      return { id: opened.id, root, stateDir: place.stateDir, directories: place }
    },
    connect() {
      const reader = createAccountProjectLineReader()
      const lines: AccountProjectLine[] = []
      const closing = new AbortController()
      const done = rows.serve(async (bytes) => { lines.push(...reader.push(bytes).lines) }, closing.signal)
      return {
        lines,
        row: (id: string) => lines.findLast((line) => line.kind === "project" && line.project.id === id),
        project(id: string) { const line = this.row(id); return line?.kind === "project" ? line.project : undefined },
        async until(ready: () => boolean) { while (!ready()) await Bun.sleep(1) },
        async close() { closing.abort(); await done },
      }
    },
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}

describe("the rows of the Projects view", () => {
  it("name every project at once, also one without its folder and one that no list shows, and their numbers follow", async () => {
    await using f = await view()
    const listed = await f.project("listed", "one", "two")
    f.registry.register(listed.id)
    const forgotten = await f.project("forgotten", "one")
    const lost = await f.project("lost", "one")
    f.registry.register(lost.id)
    fs.rmSync(lost.root, { recursive: true })
    const letNumbersCome = f.holdNumbers()
    const client = f.connect()
    await client.until(() => client.lines.length >= 4)
    expect(client.lines.map((line) => line.kind)).toEqual(["project", "project", "project", "ready"])
    expect(client.row(listed.id)).toMatchObject({ project: { label: "listed", root: listed.root, folderGone: false, unlisted: false, state: { kind: "asleep" }, data: { directory: listed.stateDir, moved: true } } })
    expect(client.row(forgotten.id)).toMatchObject({ project: { folderGone: false, unlisted: true, lastUsedAt: expect.any(Number) } })
    expect(client.row(lost.id)).toMatchObject({ project: { root: lost.root, folderGone: true, unlisted: false } })
    expect(client.lines.some((line) => line.kind === "project" && line.project.measured !== undefined)).toBeFalse()
    letNumbersCome()
    await client.until(() => client.lines.length >= 7)
    expect(client.row(listed.id)).toMatchObject({ project: { measured: { chats: 2, bytes: expect.any(Number) } } })
    expect(client.row(lost.id)).toMatchObject({ project: { measured: { chats: 1, bytes: expect.any(Number) } } })
    expect(f.measured.toSorted()).toEqual([listed.id, forgotten.id, lost.id].toSorted())
    // Each job starts a Worker.
    expect(f.jobs()).toBe(1)
    await client.close()
    // Nothing follows a view that closed.
    expect(f.watchers.size).toBe(0)
    f.registry.forget(listed.id)
    await Bun.sleep(5)
    expect(f.measured).toHaveLength(3)
  })

  it("follow a project that ends, that opens, and whose chats change while it is open", async () => {
    await using f = await view()
    const { id } = await f.project("app", "one")
    const gone = await f.project("gone")
    const client = f.connect()
    await client.until(() => client.lines.length >= 5)
    const runtime = new OpenProject()
    f.setSlot(id, { state: "open", runtime })
    await client.until(() => client.row(id)?.kind === "project" && JSON.stringify(client.row(id)).includes(`"chats":2`))
    expect(client.row(id)).toMatchObject({ project: { state: { kind: "open" }, measured: { chats: 2, bytes: expect.any(Number) } } })
    runtime.chats.add("open three")
    runtime.change("open three")
    await client.until(() => JSON.stringify(client.row(id)).includes(`"chats":3`))
    fs.rmSync(join(f.userDataRoot, "projects", gone.id), { recursive: true })
    f.registry.reload([gone.id])
    await client.until(() => client.lines.at(-1)?.kind === "project.removed")
    expect(client.lines.at(-1)).toEqual({ kind: "project.removed", project: gone.id })
    expect(f.measured).toHaveLength(2)
    await client.close()
    expect(runtime.followers).toBe(0)
  })

  it("have numbers only once both were read, so none that is still to come looks like one that cannot be read", async () => {
    await using f = await view()
    const { id } = await f.project("app", "one")
    f.setSlot(id, { state: "open", runtime: new OpenProject() })
    const letNumbersCome = f.holdNumbers()
    const client = f.connect()
    await client.until(() => f.measured.length === 1)
    await Bun.sleep(5)
    expect(client.project(id)).toBeDefined()
    expect(client.project(id)?.measured).toBeUndefined()
    letNumbersCome()
    await client.until(() => client.project(id)?.measured !== undefined)
    expect(client.project(id)?.measured).toEqual({ chats: 2, bytes: expect.any(Number) })
    await client.close()
  })

  it("keep the count of a project that closes meanwhile, and count one that closed before its own state named its chats", async () => {
    await using f = await view()
    const [counted, uncounted] = [await f.project("counted", "one"), await f.project("uncounted", "one")]
    f.setSlot(counted.id, { state: "open", runtime: new OpenProject() })
    f.setSlot(uncounted.id, { state: "open", runtime: new OpenProject(new Promise(() => {})) })
    const letNumbersCome = f.holdNumbers()
    const client = f.connect()
    await client.until(() => f.measured.length > 0)
    await Bun.sleep(5)
    for (const endClose of [counted, uncounted].map(f.close)) endClose()
    letNumbersCome()
    await client.until(() => [counted, uncounted].every(({ id }) => client.project(id)?.measured !== undefined))
    expect([counted, uncounted].map(({ id }) => client.project(id)?.measured?.chats)).toEqual([2, 1])
    await client.close()
  })

  it("read the numbers of a project that closes once it is closed, and those of the others meanwhile", async () => {
    await using f = await view()
    const [closing, closesLater, asleep] = [await f.project("closing", "one"), await f.project("later", "one", "two"), await f.project("asleep", "one")]
    const endClose = f.close(closing)
    f.setSlot(closesLater.id, { state: "open", runtime: new OpenProject(new Promise(() => {})) })
    const client = f.connect()
    await client.until(() => client.project(asleep.id)?.measured !== undefined)
    const endLaterClose = f.close(closesLater)
    await client.until(() => client.project(closesLater.id)?.state.kind === "closing")
    await Bun.sleep(5)
    for (const { id } of [closing, closesLater]) {
      expect(client.project(id)?.state).toEqual({ kind: "closing" })
      expect(client.project(id)?.measured).toBeUndefined()
    }
    endClose()
    await client.until(() => client.project(closing.id)?.measured !== undefined)
    expect(client.project(closing.id)).toMatchObject({ state: { kind: "asleep" }, measured: { chats: 1, bytes: expect.any(Number) } })
    endLaterClose()
    await client.until(() => client.project(closesLater.id)?.measured !== undefined)
    expect(client.project(closesLater.id)?.measured?.chats).toBe(2)
    await client.close()
  })

  it("count the chats of a project whose open fails once it failed, and never call them unreadable before", async () => {
    await using f = await view()
    const [opening, opensLater, unreadable] = [await f.project("opening", "one"), await f.project("later", "one", "two"), await f.project("unreadable")]
    write(join(unreadable.stateDir, "flywheel.sqlite"), "no store")
    const failOpen = f.failingOpen(opening)
    const client = f.connect()
    // This one begins to open while its numbers are read.
    const letNumbersCome = f.holdNumbers()
    await client.until(() => f.measured.length === 3)
    const failLaterOpen = f.failingOpen(opensLater)
    letNumbersCome()
    await client.until(() => client.project(unreadable.id)?.measured !== undefined)
    await client.until(() => client.project(opensLater.id)?.state.kind === "starting")
    await Bun.sleep(5)
    for (const { id } of [opening, opensLater]) {
      expect(client.project(id)?.state).toEqual({ kind: "starting" })
      expect(client.project(id)?.measured).toBeUndefined()
    }
    for (const fail of [failOpen, failLaterOpen]) fail()
    await client.until(() => [opening, opensLater].every(({ id }) => client.project(id)?.measured !== undefined))
    expect([opening, opensLater].map(({ id }) => client.project(id)?.measured?.chats)).toEqual([1, 2])
    expect(client.project(opening.id)?.state.kind).toBe("failed")
    // A later open changes nothing about numbers that were read, also not about one that nobody can read.
    const reads = f.measured.length
    expect(client.project(unreadable.id)?.measured?.chats).toBeUndefined()
    f.setSlot(unreadable.id, { state: "opening", opening: new Promise(() => {}) })
    f.setSlot(unreadable.id, { state: "failed", error: new Error("the open failed") })
    f.failingOpen(opening)()
    await Bun.sleep(5)
    expect(f.measured).toHaveLength(reads)
    expect(client.lines.filter((line) => line.kind === "project" && line.project.id === opening.id && line.project.measured !== undefined && line.project.measured.chats === undefined)).toEqual([])
    await client.close()
  })

  it("show the size and the count of a project that opens normally with one read of its files", async () => {
    await using f = await view()
    const { id } = await f.project("app", "one")
    const letNumbersCome = f.holdNumbers()
    const client = f.connect()
    await client.until(() => f.measured.length === 1)
    f.setSlot(id, { state: "opening", opening: new Promise(() => {}) })
    f.setSlot(id, { state: "open", runtime: new OpenProject() })
    letNumbersCome()
    await client.until(() => client.project(id)?.measured !== undefined)
    expect(client.project(id)?.measured).toEqual({ chats: expect.any(Number), bytes: expect.any(Number) })
    await Bun.sleep(5)
    expect(f.measured).toHaveLength(1)
    await client.close()
  })

  it("show a project whose folder is gone with its own data, not with that of the project that has its path now", async () => {
    await using f = await view({ choose: false })
    const repository = (origin: string): void => { write(join(f.top, "app", ".git", "config"), `[remote "origin"]\n\turl = https://git.test/${origin}\n`) }
    repository("lost")
    const lost = await f.project("app", "one", "two", "three")
    changeProject(f.userDataRoot, lost.id, ({ checkedStore: _checked, ...project }) => project)
    fs.rmSync(lost.root, { recursive: true })
    repository("next")
    const next = await f.project("app", "one")
    expect(next.id).not.toBe(lost.id)
    f.registry.reload([lost.id])
    const client = f.connect()
    await client.until(() => [lost, next].every(({ id }) => client.project(id)?.measured !== undefined))
    expect(client.project(next.id)).toMatchObject({ folderGone: false, data: { directory: join(next.root, ".flywheel"), moved: false }, measured: { chats: 1 } })
    expect(client.project(lost.id)).toMatchObject({ folderGone: true, data: { directory: join(f.userDataRoot, "projects", lost.id) }, measured: { chats: 0 } })
    expect(client.project(lost.id)?.lastUsedAt).toBeUndefined()
    // Git was asked nothing about the other project's store in the name of the lost one.
    expect(f.registry.entry(lost.id).checkedStore).toBeUndefined()
    await client.close()
  })

  it.skipIf(process.platform === "win32")("show every other project when one folder cannot be read, and that one without its data", async () => {
    await using f = await view({ choose: false })
    const healthy = await f.project("healthy", "one")
    const blocked = await f.project("blocked")
    // A link to itself refuses each look, also one of the superuser, as a folder without permission does.
    fs.rmSync(join(blocked.root, ".flywheel"), { recursive: true, force: true })
    fs.symlinkSync(".flywheel", join(blocked.root, ".flywheel"))
    const client = f.connect()
    await client.until(() => [healthy, blocked].every(({ id }) => client.project(id)?.measured !== undefined))
    expect(client.lines.some((line) => line.kind === "ready")).toBeTrue()
    expect(client.project(healthy.id)?.measured).toEqual({ chats: 1, bytes: expect.any(Number) })
    expect(client.project(blocked.id)).toMatchObject({ label: "blocked", root: blocked.root, folderGone: false, state: { kind: "asleep" } })
    expect(client.project(blocked.id)?.data).toBeUndefined()
    expect(client.project(blocked.id)?.measured).toEqual({})
    await client.close()
  })

  it("have the size of what a deletion takes: everything but the files that Git tracks", async () => {
    await using f = await view({ choose: false })
    const { id, root } = await f.project("app", "one")
    fs.mkdirSync(join(root, ".git"))
    const large = "x".repeat(1_000_000)
    const bytes = async () => {
      const client = f.connect()
      await client.until(() => client.project(id)?.measured !== undefined)
      await client.close()
      return client.project(id)?.measured?.bytes ?? Number.NaN
    }
    const before = await bytes()
    write(join(root, ".flywheel", "skills", "ours", "SKILL.md"), large)
    f.account.track(".flywheel/skills/ours/SKILL.md")
    expect(await bytes()).toBe(before)
    write(join(root, ".flywheel", "skills", "theirs", "SKILL.md"), large)
    write(join(root, ".flywheel", "worktrees", "side", "large"), large)
    expect(await bytes()).toBe(before + 2 * large.length)
  })

  it("have the size of a folder without a store too, and not of what a link in it names", async () => {
    await using f = await view({ choose: false })
    const { id, root } = await f.project("app")
    expect(fs.existsSync(join(root, ".flywheel", "flywheel.sqlite"))).toBeFalse()
    const measured = async () => {
      const told = Promise.withResolvers<number | undefined>()
      await f.numbers.measure([id], ({ bytes }) => { told.resolve(bytes) }, new AbortController().signal)
      return await told.promise ?? Number.NaN
    }
    const before = await measured()
    write(join(root, ".flywheel", "log", "start.jsonl"), "x".repeat(1_000))
    const outside = join(f.top, "outside")
    write(join(outside, "large"), "x".repeat(1_000_000))
    fs.symlinkSync(outside, join(root, ".flywheel", "skills"), "junction")
    const link = fs.lstatSync(join(root, ".flywheel", "skills")).size
    expect(await measured()).toBe(before + 1_000 + link)
  })

  it("ask Git about one project at a time, show the numbers of the others meanwhile, and end Git with the view", async () => {
    const asked: { readonly root: string; readonly signal: AbortSignal | undefined; readonly answer: () => void }[] = []
    let running = 0
    let most = 0
    await using f = await view({
      choose: false,
      git: async (command, options) => {
        most = Math.max(most, ++running)
        const answered = Promise.withResolvers<void>()
        options?.signal?.addEventListener("abort", () => { answered.reject(options.signal?.reason) })
        asked.push({ root: command[2] ?? "", signal: options?.signal, answer: answered.resolve })
        try { await answered.promise } finally { running -= 1 }
        return { exitCode: 0, stdoutBytes: new Uint8Array(), stdout: "", stderr: "", timedOut: false }
      },
    })
    const projects: Awaited<ReturnType<typeof f.project>>[] = []
    for (const name of ["first", "second", "third"]) {
      fs.mkdirSync(join(f.top, name, ".git"), { recursive: true })
      const project = await f.project(name, "one")
      changeProject(f.userDataRoot, project.id, ({ checkedStore: _checked, ...record }) => record)
      f.registry.reload([project.id])
      projects.push(project)
    }
    const client = f.connect()
    await client.until(() => asked.length === 1)
    asked[0]?.answer()
    // Its numbers do not wait for the next answer of Git.
    await client.until(() => asked.length === 2 && projects.some(({ id }) => client.project(id)?.measured !== undefined))
    expect(projects.filter(({ id }) => client.project(id)?.measured !== undefined).map(({ root }) => root)).toEqual([asked[0]!.root])
    await client.close()
    expect([most, running, asked.length, asked[1]?.signal?.aborted]).toEqual([1, 0, 2, true])
  })

  it("say why data stays when the account chose the Flywheel folder, and say nothing about it before that choice", async () => {
    await using f = await view({ choose: false })
    const { id, root } = await f.project("app", "one")
    const stays = async () => {
      const client = f.connect()
      await client.until(() => client.row(id) !== undefined)
      const row = client.row(id)
      await client.close()
      return row?.kind === "project" ? row.project.data : undefined
    }
    const directory = join(root, ".flywheel")
    // Its own folder holds the store, so the project cannot get another one until the data moved.
    expect(await stays()).toEqual({ directory, moved: false, keepsFolder: true })
    f.account.choose()
    expect(await stays()).toEqual({ directory, moved: false, keepsFolder: true, stays: { reason: "next-open" } })
    changeProject(f.userDataRoot, id, (project) => ({ ...project, stay: { reason: "file-held", file: "flywheel.sqlite" } }))
    f.registry.reload([id])
    expect(await stays()).toEqual({ directory, moved: false, keepsFolder: true, stays: { reason: "file-held", file: "flywheel.sqlite" } })
    changeProject(f.userDataRoot, id, ({ stay: _stay, ...project }) => ({ ...project, checkedStore: { file: "any", tracked: true } }))
    f.registry.reload([id])
    expect(await stays()).toMatchObject({ moved: true, stays: { reason: "tracked-store" } })
    expect(await stays()).not.toHaveProperty("keepsFolder")
    const home = f.registry.open(join(f.top, "home"))
    const client = f.connect()
    await client.until(() => client.row(home.id) !== undefined)
    expect(client.row(home.id)).toMatchObject({ project: { accountHome: true, data: { moved: false, stays: { reason: "account-home" } } } })
    await client.close()
  })

  it("say on every account that the repository tracks the store, and on a new one also that another disk keeps the data", async () => {
    for (const earlierRelease of [true, false]) {
      const disks = new Map<string, number>()
      await using f = await view({ choose: false, earlierRelease, deviceOf: (path) => disks.get(path) ?? 1 })
      disks.set(join(f.top, "far"), 2)
      const far = await f.project("far")
      const near = await f.project("near")
      const tracked = await f.project("tracked")
      write(join(tracked.root, ".flywheel", "flywheel.sqlite"), "of the repository")
      changeProject(f.userDataRoot, tracked.id, (project) => ({ ...project, checkedStore: { file: "any", tracked: true } }))
      f.registry.reload([tracked.id])
      const client = f.connect()
      await client.until(() => client.project(tracked.id) !== undefined)
      expect(client.project(tracked.id)?.data).toMatchObject({ moved: true, stays: { reason: "tracked-store" } })
      expect(client.project(near.id)?.data).toEqual({ directory: near.stateDir, moved: !earlierRelease })
      expect(client.project(far.id)?.data).toEqual({ directory: join(far.root, ".flywheel"), moved: false, ...(earlierRelease ? {} : { stays: { reason: "another-disk" } }) })
      // The settings and the prompt history move only once the person chose the Flywheel folder.
      write(join(f.userDataRoot, "projects", far.id, "settings.toml"), "")
      const later = f.connect()
      await later.until(() => later.project(far.id) !== undefined)
      if (!earlierRelease) expect(later.project(far.id)?.data?.stays).toEqual({ reason: "another-disk", settingsMoved: true })
      await Promise.all([client.close(), later.close()])
    }
  })
})

describe("the number of chats that an act on a project asks for", () => {
  it("is read after the close of a project that closes", async () => {
    await using f = await view()
    const project = await f.project("app", "one")
    const endClose = f.close(project)
    const chats = f.numbers.chats(project.id, new AbortController().signal)
    await Bun.sleep(5)
    endClose()
    expect(await chats).toBe(1)
  })

  it("is read after an open that fails", async () => {
    await using f = await view()
    const project = await f.project("app", "one")
    const failOpen = f.failingOpen(project)
    const chats = f.numbers.chats(project.id, new AbortController().signal)
    await Bun.sleep(5)
    failOpen()
    expect(await chats).toBe(1)
  })
})
