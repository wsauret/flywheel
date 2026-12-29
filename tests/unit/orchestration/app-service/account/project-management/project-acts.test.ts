import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"

import { projectFolders } from "../../../../../../src/infra/projects/project-place.js"
import { entryName, openProject, type ProjectId } from "../../../../../../src/infra/projects/project-records.js"
import { createAccountProjectRegistry } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createAccountService } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { projectOfClient } from "../../../../../../src/orchestration/app-service/account/connections/project-of-client.js"
import { createProjectNumbers } from "../../../../../../src/orchestration/app-service/account/project-management/project-numbers.js"
import { createProjectStates } from "../../../../../../src/orchestration/app-service/account/known/project-states.js"
import { createProjectActs } from "../../../../../../src/orchestration/app-service/account/project-management/project-acts.js"
import { measureProjects } from "../../../../../../src/orchestration/app-service/background/project-measure.js"
import type { ReplacementBlockerReason } from "../../../../../../src/orchestration/app-service/executor/replacement-blockers.js"
import { leaveProject } from "../../../../../../src/orchestration/app-service/place/leave-project.js"
import { claimSettledProject, endOwnersOfProject, settleProjectPlace } from "../../../../../../src/orchestration/app-service/place/settle-project-place.js"
import type { AccountProjectRequest } from "../../../../../../src/protocol/runtime/project-acts.js"
import { startRefusalOf } from "../../../../../../src/protocol/runtime/serve-handshake.js"
import { accountAt, temporaryDirectories } from "../../../../../helpers/directories.js"
import { addChat, chatsOf, machine, write } from "../../place/_place-fixture.js"

const temporaryDirectory = temporaryDirectories()
const never = new AbortController().signal

/** The account service of one machine, whose projects open without a runtime of their own. */
async function service({ choose = true } = {}) {
  const account = machine(temporaryDirectory("flywheel-acts-"))
  const { top, userDataRoot, run } = account
  if (choose) account.choose()
  const directories = accountAt(userDataRoot)
  const cleanup = new AsyncDisposableStack()
  const registry = createAccountProjectRegistry(directories)
  cleanup.defer(() => registry.dispose())
  const attended = new Set<ProjectId>()
  const works = new Map<ProjectId, ReplacementBlockerReason>()
  /** The projects that a window opens while the service asks what works there. */
  const attaches = new Set<ProjectId>()
  /** Why the next opens of a project fail. */
  const faults = new Map<ProjectId, string>()
  const closed: string[] = []
  const ended: ProjectId[] = []
  interface Runtime { readonly id: ProjectId; attended(): boolean; dispose(): Promise<void> }
  const projects = createAccountService<Runtime>({
    selectDirectories: registry.directories,
    isAt: registry.isAt,
    claimProject: (id) => claimSettledProject(directories, () => registry.present(id), "installed", { run, buildProven: async () => true }),
    openProject: async (id, _directories, _step, claim) => {
      const fault = faults.get(id)
      if (fault !== undefined) throw new Error(fault)
      return { id, attended: () => attended.has(id), dispose: async () => { claim.leave(undefined); closed.push(id) } }
    },
    recordTrustedAttach: registry.register,
  })
  projects.openAdmission()
  cleanup.defer(() => projects.dispose())
  const states = createProjectStates({ service: () => projects, registry, forgotten() {} })
  const numbers = createProjectNumbers<Runtime>({
    userDataRoot, registry, service: projects, run,
    follow: ({ id }) => ({ load: async () => {}, rows: () => Object.keys(chatsOf(registry.folders(id).stateDir)).map((chat) => ({ id: chat, title: chat, lastActiveAt: 1, active: false, working: false, unread: false })), row: () => undefined, touch() {}, position: () => 0, release() {} }),
    maintenance: { measure: (requests, measured, signal) => measureProjects(requests, signal, measured) },
  })
  const act = createProjectActs<Runtime>({
    ...directories, registry, projects, states, numbers, maintenance: { leave: (request) => leaveProject(request, run) },
    blockers: async ({ id }) => { if (attaches.has(id)) attended.add(id); const reason = works.get(id); return reason === undefined ? [] : [{ projectRoot: registry.entry(id).root, projectLabel: "it", reason }] },
    confirmEnded: (root, since) => endOwnersOfProject(userDataRoot, root, since),
    ended: (id) => { ended.push(id) },
    pollMs: 1,
  }, never)
  /** A project folder with chats, which opened and closed once. */
  const project = async (name: string, ...chats: string[]): Promise<{ readonly id: ProjectId; readonly root: string }> => {
    const root = join(top, name)
    fs.mkdirSync(root, { recursive: true })
    const opened = registry.open(root)
    const place = await settleProjectPlace(directories, opened, { run, buildProven: async () => true })
    for (const chat of chats) await addChat(place, chat, root)
    registry.register(opened.id)
    return { id: opened.id, root }
  }
  const chatNames = async (id: ProjectId): Promise<number> => {
    const { root } = registry.entry(id)
    const place = await settleProjectPlace(directories, openProject(userDataRoot, root), { run, buildProven: async () => true })
    return Object.keys(chatsOf(place.stateDir)).length
  }
  return {
    account, registry, projects, states, attended, attaches, faults, works, closed, ended, project, chatNames, run, userDataRoot, top,
    act: (request: AccountProjectRequest) => act(request, never),
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}

/** A record in `stateDir` that a Flywheel in a container has the store there open. */
const heldInContainer = (stateDir: string, owner = "container"): void => { write(join(stateDir, `project-generation.lock.shared.${owner}`), JSON.stringify({ pid: 1, owner, v: 1, start: "1", system: "other-system" })) }

/** The project `old`, whose folder is gone, and the project of a new folder with its name. */
async function lostAndNew(f: Awaited<ReturnType<typeof service>>, ...newChats: string[]) {
  const old = await f.project("work/app", "one", "two")
  fs.rmSync(old.root, { recursive: true })
  return { old, fresh: await f.project("elsewhere/app", ...newChats) }
}

it("changes the color of a held project without opening it or changing its last use", async () => {
  await using f = await service()
  const { id } = await f.project("held")
  heldInContainer(f.registry.folders(id).stateDir)
  const before = f.states.read(id) ?? expect.unreachable("a registered project must be listed")
  expect(before.state.kind).toBe("held")
  expect(await f.act({ kind: "color", project: id, slot: 9 })).toEqual({ kind: "done", project: id })
  expect(f.states.read(id)).toEqual({ ...before, colorSlot: 9 })
  expect(f.projects.project(id)).toBeUndefined()
})

describe("the question about a project's folder", () => {
  it("names the one earlier project that the new folder looks like, with its chats and where it was, until the person says no", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f)
    const about = { kind: "about", project: fresh.id, empty: true } as const
    expect(await f.act(about)).toEqual({ kind: "about", looksLike: { project: old.id, label: "app", root: old.root, chats: 2 } })
    // A project that has a chat is asked about nothing.
    expect(await f.act({ ...about, empty: false })).toEqual({ kind: "about" })
    expect(await f.act({ kind: "decline", project: fresh.id, other: old.id })).toEqual({ kind: "done", project: fresh.id })
    expect(await f.act(about)).toEqual({ kind: "about" })
  })

  it("asks nothing about an earlier project without a chat", async () => {
    await using f = await service()
    const old = await f.project("work/app")
    fs.rmSync(old.root, { recursive: true })
    const fresh = await f.project("elsewhere/app")
    expect(await f.act({ kind: "about", project: fresh.id, empty: true })).toEqual({ kind: "about" })
  })

  it("connects the folder on yes while a window has it open, and tells that window's next attach where the chats are", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f, "here")
    await f.projects.open(fresh.id)
    f.attended.add(fresh.id)
    expect(await f.act({ kind: "connect", project: fresh.id, into: old.id })).toEqual({ kind: "done", project: old.id, joined: fresh.id })
    expect(f.closed).toEqual([fresh.id])
    expect(f.ended).toEqual([fresh.id])
    expect(f.registry.ids()).toEqual([old.id])
    expect(f.registry.entry(old.id).root).toBe(fresh.root)
    expect(await f.chatNames(old.id)).toBe(3)
    let refusal: unknown
    try { projectOfClient(f.userDataRoot, f.registry, { projectRoot: fresh.root, project: fresh.id }) } catch (error) { refusal = startRefusalOf(error) }
    expect(refusal).toEqual({ kind: "project-ended", joined: "app" })
    await f.projects.open(old.id)
    expect(f.projects.state(old.id)).toBe("open")
  })

  it("refuses to connect while an agent works in the new project, or when the earlier folder is back, and closes nothing", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f, "here")
    const connect = { kind: "connect", project: fresh.id, into: old.id } as const
    await f.projects.open(fresh.id)
    f.works.set(fresh.id, "turn")
    expect(await f.act(connect)).toEqual({ kind: "refused", refusal: { kind: "working", label: "app" } })
    expect(f.closed).toEqual([])
    expect(await f.act({ ...connect, into: "nobody" })).toMatchObject({ kind: "refused", refusal: { kind: "unknown" } })
    const back = await f.project("work/other")
    expect(await f.act({ ...connect, into: back.id })).toEqual({ kind: "refused", refusal: { kind: "failed", message: `other has its folder again: ${back.root}.` } })
    expect(f.registry.find(fresh.id)?.project.root).toBe(fresh.root)
  })
})

describe("the folder with the data of the project at a path", () => {
  it("is where the data is now, with each folder that held it before a move or a rename, whatever path names the project", async () => {
    await using f = await service()
    const { root, id } = await f.project("work/app", "one")
    const entry = f.registry.folders(id).stateDir
    const alias = join(f.top, "alias")
    fs.symlinkSync(join(f.top, "work"), alias, "junction")
    for (const named of [root, join(alias, "app")]) expect(await f.act({ kind: "data-folder", root: named })).toEqual({ kind: "data-folder", directory: entry, former: [join(root, ".flywheel")] })
    const renamed = join(f.top, "work", "renamed")
    fs.renameSync(root, renamed)
    expect(await f.act({ kind: "data-folder", root: renamed })).toEqual({ kind: "data-folder", directory: entry, former: [join(renamed, ".flywheel"), join(root, ".flywheel")] })
  })

  it("is the project's own folder before a move, and for a folder that no record knows", async () => {
    await using f = await service({ choose: false })
    const { root } = await f.project("work/app", "one")
    expect(await f.act({ kind: "data-folder", root })).toEqual({ kind: "data-folder", directory: join(root, ".flywheel"), former: [] })
    const unknown = join(f.top, "unknown")
    fs.mkdirSync(unknown)
    expect(await f.act({ kind: "data-folder", root: unknown })).toEqual({ kind: "data-folder", directory: join(unknown, ".flywheel"), former: [] })
  })
})

describe("another folder for a project", () => {
  it("takes a folder that is no project, and refuses in words what cannot be one", async () => {
    await using f = await service()
    const old = await f.project("work/app", "one")
    fs.rmSync(old.root, { recursive: true })
    const place = (folder: string) => f.act({ kind: "place", project: old.id, folder })
    const refusal = (kind: "no-directory" | "folder-is-home" | "folder-is-flywheel") => ({ kind: "refused", refusal: { kind } }) as const
    fs.writeFileSync(join(f.top, "file"), "")
    expect(await place(join(f.top, "nowhere"))).toEqual(refusal("no-directory"))
    expect(await place(join(f.top, "file"))).toEqual(refusal("no-directory"))
    expect(await place("work")).toEqual(refusal("no-directory"))
    expect(await place(join(f.top, "home"))).toEqual(refusal("folder-is-home"))
    expect(await place("~")).toEqual(refusal("folder-is-home"))
    expect(await place(join(f.userDataRoot, "projects"))).toEqual(refusal("folder-is-flywheel"))
    fs.mkdirSync(join(f.top, "home", "code"))
    expect(await place("~/code")).toEqual({ kind: "done", project: old.id })
    expect(f.registry.find(old.id)).toMatchObject({ folderGone: false, project: { root: join(f.top, "home", "code") } })
    expect(await f.chatNames(old.id)).toBe(1)
  })

  it("asks before it makes one project of two that hold chats, and joins them once the person agreed", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f, "here")
    const place = { kind: "place", project: old.id, folder: fresh.root } as const
    expect(await f.act(place)).toEqual({ kind: "holds-chats", chats: 1, label: "app" })
    expect(f.registry.ids()).toHaveLength(2)
    expect(await f.act({ ...place, joins: true })).toEqual({ kind: "done", project: old.id, joined: fresh.id })
    expect(f.registry.ids()).toEqual([old.id])
    expect(await f.chatNames(old.id)).toBe(3)
  })

  it("refuses with the reason, before it asks, while the project of that folder is in use, and closes nothing", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f, "here")
    const place = { kind: "place", project: old.id, folder: fresh.root } as const
    await f.projects.open(fresh.id)
    f.attended.add(fresh.id)
    const openHere = { kind: "refused", refusal: { kind: "open-here", label: "app" } } as const
    expect(await f.act(place)).toEqual(openHere)
    expect(await f.act({ ...place, joins: true })).toEqual(openHere)
    f.attended.clear()
    f.attaches.add(fresh.id)
    expect(await f.act({ ...place, joins: true })).toEqual(openHere)
    expect(f.closed).toEqual([])
    f.attended.clear()
    await f.projects.close(fresh.id)
    heldInContainer(f.registry.folders(fresh.id).stateDir)
    expect(await f.act(place)).toEqual({ kind: "refused", refusal: { kind: "held", by: "another-system", label: "app" } })
    expect(f.registry.ids()).toHaveLength(2)
  })

  for (const kind of ["place", "connect"] as const) {
    it(`has joined a store that is still in the folder when ${kind} answers, and the project stays one when its open fails`, async () => {
      await using f = await service({ choose: false })
      const [fresh, later] = [await f.project("elsewhere/app", "here"), await f.project("elsewhere/later", "there")]
      f.account.choose()
      const old = await f.project("work/app", "one", "two")
      fs.rmSync(old.root, { recursive: true })
      const chats = (): number => Object.keys(chatsOf(f.registry.folders(old.id).stateDir)).length
      const joinFolder = (from: typeof fresh) => f.act(kind === "place" ? { kind, project: old.id, folder: from.root, joins: true } : { kind, project: from.id, into: old.id })
      expect(await joinFolder(fresh)).toEqual({ kind: "done", project: old.id, joined: fresh.id })
      expect([f.projects.state(old.id), chats()]).toEqual(["open", 3])
      await f.projects.close(old.id)
      fs.rmSync(fresh.root, { recursive: true })
      f.faults.set(old.id, "no executor")
      expect(await joinFolder(later)).toEqual({ kind: "done", project: old.id, joined: later.id })
      expect(f.registry.ids()).toEqual([old.id])
      f.faults.clear()
      await f.projects.open(old.id)
      expect(chats()).toBe(4)
    })
  }

  it("asks the same for a folder with chats that no entry knows, and joins an empty project without a question", async () => {
    await using f = await service()
    const { old, fresh } = await lostAndNew(f)
    const unknown = join(f.top, "unknown")
    fs.mkdirSync(unknown)
    const { userDataRoot } = f
    await addChat({ ...accountAt(userDataRoot), ...projectFolders(userDataRoot, { id: entryName("none"), root: unknown }), stateDir: f.registry.folders(old.id).stateDir, executionCwd: unknown }, "three", unknown)
    fs.cpSync(join(userDataRoot, "projects", old.id, "flywheel.sqlite"), join(unknown, ".flywheel", "flywheel.sqlite"))
    expect(await f.act({ kind: "place", project: old.id, folder: unknown })).toEqual({ kind: "holds-chats", chats: 3, label: "unknown" })
    expect(await f.act({ kind: "place", project: old.id, folder: fresh.root })).toEqual({ kind: "done", project: old.id, joined: fresh.id })
    expect(f.registry.find(fresh.id)).toBeUndefined()
  })

  it("refuses a project whose data is in its own folder, and one that a window has open", async () => {
    await using f = await service({ choose: false })
    const inFolder = await f.project("app", "one")
    fs.mkdirSync(join(f.top, "target"))
    const place = { kind: "place", project: inFolder.id, folder: join(f.top, "target") } as const
    expect(await f.act(place)).toEqual({ kind: "refused", refusal: { kind: "data-in-folder" } })
    f.account.choose()
    await f.projects.open(inFolder.id)
    f.attended.add(inFolder.id)
    expect(await f.act(place)).toEqual({ kind: "refused", refusal: { kind: "open-here" } })
    f.attended.clear()
    expect(await f.act(place)).toEqual({ kind: "done", project: inFolder.id })
  })
})

describe("the deletion of a project", () => {
  it("is refused with the reason while the project is in use, and otherwise closes it, deletes it, and names it to the service", async () => {
    await using f = await service()
    const { id, root } = await f.project("app", "one")
    const request = { kind: "delete", project: id } as const
    await f.projects.open(id)
    f.attended.add(id)
    expect(await f.act(request)).toEqual({ kind: "refused", refusal: { kind: "open-here" } })
    f.attended.clear()
    f.works.set(id, "shell")
    expect(await f.act(request)).toEqual({ kind: "refused", refusal: { kind: "working" } })
    f.works.clear()
    f.attaches.add(id)
    expect(await f.act(request)).toEqual({ kind: "refused", refusal: { kind: "open-here" } })
    expect(f.closed).toEqual([])
    f.attaches.clear()
    f.attended.clear()
    expect(await f.act(request)).toEqual({ kind: "done" })
    expect([f.closed, f.ended, f.registry.ids()]).toEqual([[id], [id], []])
    expect(fs.existsSync(root)).toBeTrue()
    expect(await f.act(request)).toEqual({ kind: "refused", refusal: { kind: "unknown" } })
  })

  it("is refused for the account home, and for a project that another Flywheel has open", async () => {
    await using f = await service()
    const home = f.registry.open(join(f.top, "home"))
    expect(await f.act({ kind: "delete", project: home.id })).toEqual({ kind: "refused", refusal: { kind: "account-home" } })
    const { id } = await f.project("app", "one")
    heldInContainer(f.registry.folders(id).stateDir)
    expect(await f.act({ kind: "delete", project: id })).toEqual({ kind: "refused", refusal: { kind: "held", by: "another-system" } })
    expect(f.registry.find(id)).toBeDefined()
  })

  it("is done for a project whose folder is gone while another Flywheel has the project open that is at its path now", async () => {
    await using f = await service({ choose: false })
    const lost = await f.project("app", "one")
    fs.rmSync(lost.root, { recursive: true })
    write(join(lost.root, ".git", "config"), '[remote "origin"]\n\turl = https://example.invalid/other.git\n')
    const fresh = await f.project("app", "two")
    expect(fresh.id).not.toBe(lost.id)
    heldInContainer(f.registry.folders(fresh.id).stateDir)
    const stateOf = ({ id, root }: typeof lost) => f.states.stateOf({ id, projectRoot: root })
    expect(stateOf(fresh)).toEqual({ kind: "held", by: "another-system" })
    expect(stateOf(lost)).toEqual({ kind: "asleep" })
    expect(await f.act({ kind: "delete", project: lost.id })).toEqual({ kind: "done" })
    expect(f.registry.ids()).toEqual([fresh.id])
    expect(Object.keys(chatsOf(f.registry.folders(fresh.id).stateDir))).toHaveLength(1)
  })
})

describe("chats that wait in the project's folder", () => {
  /** A project with one chat in its entry, and one chat in a second store that a container has open. */
  async function waiting(f: Awaited<ReturnType<typeof service>>, { damaged = false } = {}) {
    const { id, root } = await f.project("app", "one")
    const second = join(root, ".flywheel")
    const other = await f.project("maker", "two")
    fs.mkdirSync(second, { recursive: true })
    fs.copyFileSync(join(f.registry.folders(other.id).stateDir, "flywheel.sqlite"), join(second, "flywheel.sqlite"))
    if (damaged) fs.writeFileSync(join(second, "flywheel.sqlite"), fs.readFileSync(join(second, "flywheel.sqlite")).fill(0x5a, 4096))
    heldInContainer(second)
    await f.projects.open(id)
    while (f.registry.entry(id).stay === undefined) await Bun.sleep(1)
    return { id, second, wait: f.registry.entry(id).stay?.waiting }
  }

  it("have joined at the answer when the person says that the other Flywheel ended", async () => {
    await using f = await service()
    const { id, wait } = await waiting(f)
    expect(wait).toMatchObject({ count: 1, running: false })
    expect(f.states.read(id)?.waiting).toEqual(wait)
    f.attended.add(id)
    expect(await f.act({ kind: "join-waiting", project: id, since: wait?.since ?? 0 })).toEqual({ kind: "done", project: id })
    expect([f.closed, f.projects.state(id), f.registry.entry(id).stay]).toEqual([[id], "open", undefined])
    expect(await f.chatNames(id)).toBe(2)
  })

  it("answers why they did not join", async () => {
    await using f = await service()
    const { id, second, wait } = await waiting(f, { damaged: true })
    const yes = { kind: "join-waiting", project: id, since: wait?.since ?? 0 } as const
    f.faults.set(id, "no executor")
    expect(await f.act(yes)).toEqual({ kind: "refused", refusal: { kind: "failed", message: "no executor" } })
    f.faults.clear()
    expect(await f.act(yes)).toEqual({ kind: "refused", refusal: { kind: "failed", message: "The data stays in the project folder, because this version of Flywheel cannot read it." } })
    // It came back after the time that the question named.
    await Bun.sleep(5)
    heldInContainer(second, "again")
    expect(await f.act(yes)).toEqual({ kind: "refused", refusal: { kind: "held", by: "another-system" } })
    expect(f.projects.state(id)).toBe("open")
  })

  it("join after the agent that works in the project", async () => {
    await using f = await service()
    const { id, wait } = await waiting(f)
    f.works.set(id, "turn")
    expect(await f.act({ kind: "join-waiting", project: id, since: wait?.since ?? 0 })).toEqual({ kind: "done", project: id })
    await Bun.sleep(10)
    expect(f.closed).toEqual([])
    expect(f.states.read(id)?.waiting?.ended).toBeTrue()
    f.works.clear()
    while (f.registry.entry(id).stay !== undefined) await Bun.sleep(1)
    expect(f.closed).toEqual([id])
  })
})
