import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"

import type { OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { accountProjectDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { openProject, recordedProject } from "../../../../../src/infra/projects/project-records.js"
import { untrackedStores } from "../../../../../src/orchestration/app-service/account/known/untracked-stores.js"
import { createClosedProjects } from "../../../../../src/orchestration/app-service/background/closed-project-chats.js"
import { readableDirectories } from "../../../../../src/orchestration/app-service/place/tracked-store.js"
import type { ClosedChatsRequest } from "../../../../../src/protocol/rpc/closed-chats-schemas.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { addChat, chatsOf, machine, NO_ANSWER, write } from "./_place-fixture.js"

const temporaryDirectory = temporaryDirectories()

/** A checkout whose folder holds a store, which the answer of Git says is tracked or not. */
async function checkout(git: { readonly stdout?: string; readonly stderr?: string; readonly exitCode?: number }) {
  const project = machine(temporaryDirectory("flywheel-tracked-"))
  // Another account made it, so this one has no record of the project.
  await addChat(accountProjectDirectories(accountAt(join(project.top, "someone", ".flywheel")), project.root), "theirs", project.root)
  fs.mkdirSync(join(project.root, ".git"))
  let asked = 0
  const run: OwnedCommandRunner = async () => {
    asked += 1
    return { exitCode: 0, stdout: "", stderr: "", ...git, stdoutBytes: new Uint8Array(), timedOut: false }
  }
  return { ...project, run, asked: () => asked, selected: accountProjectDirectories(accountAt(project.userDataRoot), project.root) }
}
const TRACKED = { stdout: ".flywheel/flywheel.sqlite\0" }
const FAULT = { exitCode: 128, stderr: "fatal: index file corrupt" }

test("a command that reads finds a project without its tracked store, and refuses the store of a folder that never opened", async () => {
  const own = await checkout({})
  expect(await readableDirectories(own.selected, own.run)).toEqual(own.selected)

  const brought = await checkout(TRACKED)
  await expect(readableDirectories(brought.selected, brought.run)).rejects.toThrow("came with the repository")
  openProject(brought.userDataRoot, brought.root)
  expect<string>((await readableDirectories(brought.selected, brought.run)).stateDir).toBe(brought.entry())
  expect(brought.asked()).toBe(2)

  // Without an answer nobody takes the store for one of the person.
  const unknown = await checkout(FAULT)
  await expect(readableDirectories(unknown.selected, unknown.run)).rejects.toThrow("index file corrupt")
  await expect(unknown.settle({ run: unknown.run })).rejects.toThrow("index file corrupt")

  // Without a Git that can say, the project works as in a release that did not ask.
  for (const result of NO_ANSWER) {
    const { selected } = await checkout({})
    expect(await readableDirectories(selected, async () => result)).toEqual(selected)
  }
})

test("a data folder that a run named is refused when its store came with a repository, without a look at the account's records", async () => {
  const { userDataRoot, root } = machine(temporaryDirectory("flywheel-tracked-"))
  const asked: string[] = []
  /** Git as it answers from inside the folder: the names are below it. */
  const git = (tracked: string): OwnedCommandRunner => async (command) => {
    asked.push(command[command.indexOf("-C") + 1]!)
    return { ...NO_ANSWER[1]!, exitCode: 0, stderr: "", stdout: tracked }
  }
  const named = (...names: string[]) => {
    const stateDir = projectStateDir(join(root, ...names))
    return { ...accountProjectDirectories(accountAt(userDataRoot), root), stateDir, settingsDir: stateDir, namesData: true as const }
  }
  fs.mkdirSync(join(root, ".git"))
  const evidence = named("evidence")
  expect(await readableDirectories(evidence, git("flywheel.sqlite\0"))).toBe(evidence)
  expect(asked).toEqual([])

  // A side file counts too, because SQLite reads it with the store.
  for (const file of ["flywheel.sqlite", "flywheel.sqlite-wal"]) {
    write(join(evidence.stateDir, file), "x")
    await expect(readableDirectories(evidence, git(`${file}\0`))).rejects.toThrow(`The store in ${evidence.stateDir} came with the repository`)
  }
  expect(await readableDirectories(evidence, git("skills/a/SKILL.md\0"))).toBe(evidence)
  expect(new Set(asked)).toEqual(new Set([evidence.stateDir]))
  expect(fs.existsSync(join(userDataRoot, "projects"))).toBeFalse()

  // An exported folder outside a repository, and a machine without Git, stay usable.
  const exported = join(temporaryDirectory("flywheel-exported-"), "run")
  write(join(projectStateDir(exported), "flywheel.sqlite"), "x")
  const alone = { ...evidence, stateDir: projectStateDir(exported) }
  expect(await readableDirectories(alone, git("flywheel.sqlite\0"))).toBe(alone)
  for (const result of NO_ANSWER) expect(await readableDirectories(evidence, async () => result)).toBe(evidence)
})

test("Git is asked about the folder of another owner without a program that the folder names", async () => {
  const project = await checkout({})
  const git: OwnedCommandRunner = async (command) => {
    const configured = command.flatMap((word, index) => command[index - 1] === "-c" ? [word] : [])
    expect(configured).toContain("core.fsmonitor=false")
    return configured.includes("safe.directory=*") ? { ...NO_ANSWER[1]!, exitCode: 0, stderr: "", stdout: TRACKED.stdout } : NO_ANSWER[1]!
  }
  expect<string>((await project.settle({ run: git })).stateDir).toBe(project.entry())
})

test("a store that a running checkout writes is not taken for one of the person, in that call or later", async () => {
  /** A checkout that wrote the store and still has the lock, and a Git that names the store once the lock is gone. */
  async function running() {
    const project = machine(temporaryDirectory("flywheel-tracked-"))
    const lock = join(project.root, ".git", "index.lock")
    write(lock, "")
    await addChat(accountProjectDirectories(accountAt(join(project.top, "someone", ".flywheel")), project.root), "theirs", project.root)
    const named = () => ({ ...NO_ANSWER[1]!, exitCode: 0, stderr: "", stdout: fs.existsSync(lock) ? "" : TRACKED.stdout })
    return { ...project, lock, named, run: (async () => named()) satisfies OwnedCommandRunner, selected: accountProjectDirectories(accountAt(project.userDataRoot), project.root) }
  }
  const project = await running()
  await expect(readableDirectories(project.selected, project.run)).rejects.toThrow("Git changes the files")
  await expect(project.settle({ run: project.run })).rejects.toThrow("Git changes the files")
  expect(openProject(project.userDataRoot, project.root).checkedStore).toBeUndefined()
  fs.rmSync(project.lock)
  expect<string>((await project.open({ run: project.run })).stateDir).toBe(project.entry())
  expect(chatsOf(project.entry())).toEqual({})

  // The checkout ends after Git read the index and before it answered.
  const ending = await running()
  const directories = await ending.open({ run: async () => { const result = ending.named(); fs.rmSync(ending.lock, { force: true }); return result } })
  expect<string>(directories.stateDir).toBe(ending.entry())

  // It begins and ends while Git answers for the store that was there before.
  const replaced = await running()
  fs.rmSync(replaced.lock)
  let asked = 0
  await replaced.open({
    run: async () => {
      asked += 1
      if (asked > 1) return replaced.named()
      const store = join(replaced.former, "flywheel.sqlite")
      fs.copyFileSync(store, `${store}.new`)
      fs.renameSync(`${store}.new`, store)
      return { ...replaced.named(), stdout: "" }
    },
  })
  expect(openProject(replaced.userDataRoot, replaced.root).checkedStore?.tracked).toBeTrue()
})

test("a lock that a killed Git left stops no open of a store that was there before, and hides none that a checkout puts in its place", async () => {
  /** A project whose store is older than the lock beside it. */
  async function locked() {
    const project = machine(temporaryDirectory("flywheel-tracked-"))
    project.track()
    await project.addFormerChat("mine")
    await Bun.sleep(20)
    const lock = join(project.root, ".git", "index.lock")
    write(lock, "")
    return { ...project, lock, store: join(project.former, "flywheel.sqlite") }
  }
  const used = await locked()
  for (const name of ["second", "third"]) {
    expect<string>((await used.open()).stateDir).toBe(used.former)
    await used.addFormerChat(name)
  }
  // The lock can be of a Git that adds the store to its index, so the answer from then does not last.
  fs.rmSync(used.lock)
  used.track(".flywheel/flywheel.sqlite")
  expect<string>((await used.open()).stateDir).toBe(used.entry())

  for (const opened of [false, true]) {
    const replaced = await locked()
    if (opened) await replaced.open()
    // As a checkout replaces an ignored file. Windows gives the new file the birth time of the deleted one.
    const store = fs.readFileSync(replaced.store)
    fs.rmSync(replaced.store)
    fs.writeFileSync(replaced.store, store)
    await expect(replaced.open()).rejects.toThrow("Git changes the files")
  }

  // Without birth times nothing says which came first.
  const timeless = await locked()
  const { statSync } = fs
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: statSync's overloads state their result by their options, which one scripted function cannot state
  using _stats = spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stats = statSync(path, options)
    return String(path) === timeless.store && typeof stats?.birthtimeMs === "number" ? Object.assign(stats, { birthtimeMs: 0 }) : stats
  }) as typeof fs.statSync)
  await expect(timeless.open()).rejects.toThrow("Git changes the files")
})

test("the list of the closed projects reads no tracked store and none that Git does not judge, and asks Git once for the others", async () => {
  const projects = { own: await checkout({}), brought: await checkout(TRACKED), unknown: await checkout(FAULT) }
  for (const { userDataRoot, root, run } of Object.values(projects)) {
    const { id } = openProject(userDataRoot, root)
    const read: ClosedChatsRequest[] = []
    const closed = untrackedStores({
      read: async (requests) => { read.push(...requests); return requests.map(({ projectRoot }) => ({ projectRoot, chats: { kind: "reading" as const } })) },
      release: async () => {},
    }, userDataRoot, { entry: () => recordedProject(userDataRoot, id)! }, run)
    const answers = [...await closed.read([{ id, projectRoot: root }]), ...await closed.read([{ id, projectRoot: root }])].map(({ chats }) => chats.kind)
    if (root === projects.unknown.root) {
      expect(read).toEqual([])
      expect(answers).toEqual(["unreadable", "unreadable"])
    } else {
      const request = { id, projectRoot: root, ...(root === projects.brought.root ? { storeTracked: true } : {}) }
      expect<unknown>(read).toEqual([request, request])
    }
  }
  expect([projects.own.asked(), projects.brought.asked(), projects.unknown.asked()]).toEqual([1, 1, 2])
  expect(fs.existsSync(projectStateDir(projects.brought.root))).toBeTrue()
})

test("a followed project whose own store a checkout replaces with a tracked one lists no chat of the repository", async () => {
  const git = { stdout: "" }
  const project = await checkout(git)
  const { id } = openProject(project.userDataRoot, project.root)
  const worker = createClosedProjects(project.userDataRoot)
  const closed = untrackedStores({ read: (requests) => worker.read(requests), release: async (root) => { worker.release(root) } }, project.userDataRoot, { entry: () => recordedProject(project.userDataRoot, id)! }, project.run)
  let held: Pick<ClosedChatsRequest, "version" | "position"> = {}
  const titles = async (): Promise<readonly string[] | undefined> => {
    for (;;) {
      const chats = (await closed.read([{ id, projectRoot: project.root, ...held }]))[0]?.chats
      if (chats?.kind === "reading") continue
      if (chats?.kind !== "whole") return undefined
      held = { version: chats.version, position: chats.position }
      return chats.rows.map(({ title }) => title)
    }
  }
  try {
    expect(await titles()).toEqual(["theirs"])
    expect(await titles()).toBeUndefined()
    expect(project.asked()).toBe(1)

    fs.rmSync(projectStateDir(project.root), { recursive: true })
    await addChat(project.selected, "of the repository", project.root)
    git.stdout = TRACKED.stdout
    expect(await titles()).toEqual([])
    expect(await titles()).toBeUndefined()
    expect(project.asked()).toBe(2)
  } finally {
    worker.dispose()
  }
})

test("a Git check that hangs holds back no other closed project, few run at once, and a release ends it", async () => {
  const { top, userDataRoot } = machine(temporaryDirectory("flywheel-tracked-"))
  const requests = Array.from({ length: 9 }, (_, index): ClosedChatsRequest => {
    const projectRoot = join(top, `checkout-${index}`)
    write(join(projectRoot, ".flywheel", "flywheel.sqlite"), "x".repeat(5_000))
    fs.mkdirSync(join(projectRoot, ".git"))
    return { id: openProject(userDataRoot, projectRoot).id, projectRoot }
  })
  const hung = requests[0]!
  const running = new Map<string, AbortSignal | undefined>()
  let most = 0
  const run: OwnedCommandRunner = async (command, options) => {
    const projectRoot = command[2]!
    running.set(projectRoot, options?.signal)
    most = Math.max(most, running.size)
    if (projectRoot === hung.projectRoot) await new Promise<void>((resolve) => { options?.signal?.addEventListener("abort", () => { resolve() }) })
    else await Bun.sleep(1)
    running.delete(projectRoot)
    return { exitCode: options?.signal?.aborted ? null : 0, stdout: "", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }
  }
  const read: string[] = []
  const closed = untrackedStores({
    read: async (asked) => { read.push(...asked.map(({ projectRoot }) => projectRoot)); return [] },
    release: async () => {},
  }, userDataRoot, { entry: (id) => recordedProject(userDataRoot, id)! }, run)

  let waiting: readonly ClosedChatsRequest[] = requests
  while (waiting.length > 1) {
    const reading = new Set((await closed.read(waiting)).map(({ projectRoot, chats }) => { expect(chats.kind).toBe("reading"); return projectRoot }))
    waiting = waiting.filter(({ projectRoot }) => reading.has(projectRoot))
  }
  expect(waiting).toEqual([hung])
  expect(read.toSorted()).toEqual(requests.slice(1).map(({ projectRoot }) => projectRoot).toSorted())
  expect(most).toBe(4)

  expect([...running.keys()]).toEqual([hung.projectRoot])
  await closed.release(hung.projectRoot)
  await Bun.sleep(1)
  expect(running.size).toBe(0)
})
