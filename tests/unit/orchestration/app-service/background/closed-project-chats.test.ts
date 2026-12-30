import { Database } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { openContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import * as locks from "../../../../../src/infra/process/locks/lock-steps.js"
import { acquireProjectStateGeneration } from "../../../../../src/orchestration/workspace-state/project-state-lease.js"
import { readEventStoreFile } from "../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { createClosedProjectChats, createClosedProjects } from "../../../../../src/orchestration/app-service/background/closed-project-chats.js"
import { projectHolder } from "../../../../../src/orchestration/app-service/runtime/project-serving-lane.js"
import type { ClosedChatsAnswer, ClosedChatsRequest } from "../../../../../src/protocol/rpc/closed-chats-schemas.js"
import { onAnotherSystem, recordOwnerElsewhere } from "../../../../helpers/another-system.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { factsRead, type StateRequest } from "../../../../helpers/state-requests.js"
import { openProject } from "../../../../../src/infra/projects/project-records.js"
import { Cut, cutAt, machine } from "../place/_place-fixture.js"
import { ask, closedProject as closedProjectAt, countedRead, storeRows } from "./_closed-project-fixture.js"

const temporary = temporaryDirectories()
const closedProject = (readStore?: typeof readEventStoreFile) => closedProjectAt(temporary("fw-closed-"), readStore)

describe("the chats of a closed project", () => {
  test("follow every change of another process, and equal a fresh read after each one", async () => {
    const f = closedProject()
    f.chats.write((store) => {
      store.create("asks")
      store.create("stops")
      store.create("agent", "subagent")
      store.create("old")
      store.ask("asks", "q1")
      store.start("stops")
      store.say("old", "e0")
    })
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["asks", "old", "stops"])
    const changes: Parameters<typeof f.chats.write>[0][] = [
      (store) => { store.rename("asks", "Renamed") },
      (store) => { store.rename("asks", "Typed name", true) },
      // A generated title never replaces the one a person typed.
      (store) => { store.rename("asks", "Generated") },
      (store) => { store.say("stops", "e1"); store.stop("stops", "answer") },
      (store) => { store.read("stops", "answer") },
      (store) => { store.start("stops") },
      (store) => { store.stop("stops", "second") },
      (store) => { store.ask("asks", "q2"); store.answer("asks", "q1") },
      (store) => { store.answer("asks", "q2"); store.close("asks") },
      (store) => { store.create("new"); store.start("new"); store.say("new", "e2") },
      (store) => { store.remove("old") },
    ]
    for (const change of changes) {
      f.chats.write(change)
      expect(await f.check()).toBe("changed")
      expect(f.held()).toEqual(await f.fresh())
    }
    expect(f.rows.get("asks")).toMatchObject({ title: "Typed name", active: false, unread: false })
    const second = f.rows.get("stops")
    expect(second).toMatchObject({ announcedStop: "second", stopped: { stopKey: "second", firstLine: "second." } })
    expect(second?.lastActiveAt).toBe(second?.stopped?.stoppedAt)
    expect(f.titles()).toEqual(["Typed name", "new", "stops"])
  })

  test("a check with no change reads no fact, and one change reads only itself, whatever the number of chats and also after a check that the store refused", async () => {
    const costs = await Promise.all([3, 60].map(async (count) => {
      const taken: StateRequest[] = []
      let statementsUntilBusy = Number.POSITIVE_INFINITY
      const f = closedProject((file, read, options) => {
        if (statementsUntilBusy === 0) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
        statementsUntilBusy -= 1
        return countedRead(taken)(file, read, options)
      })
      const refused = async (statements: number, expected: "deferred" | undefined) => {
        statementsUntilBusy = statements
        expect(await f.check()).toBe(expected)
        statementsUntilBusy = Number.POSITIVE_INFINITY
      }
      f.chats.write((store) => { for (let index = 0; index < count; index += 1) { store.create(`chat-${index}`); store.start(`chat-${index}`); store.stop(`chat-${index}`, `a${index}`) } })
      await f.check()
      const cost = async () => {
        taken.length = 0
        const news = await f.check()
        return { news, reads: taken.filter((request) => request.method.startsWith("read")).length, facts: factsRead(taken) }
      }
      const idle = await cost()
      f.chats.write((store) => { store.rename("chat-1", "Renamed") })
      const change = await cost()
      // Unchanged files need no statement, so the refusal never fires.
      await refused(0, undefined)
      const idleAfterRefusal = await cost()
      f.chats.write((store) => { store.rename("chat-1", "Again") })
      // The check sees that a fact is new, and then cannot read it.
      await refused(1, "deferred")
      return { idle, change, idleAfterRefusal, changeAfterRefusal: await cost() }
    }))
    const nothing = { news: undefined, reads: 0, facts: 0 }
    const one = { news: "changed", reads: 1, facts: 1 } as const
    expect(costs[0]).toEqual({ idle: nothing, change: one, idleAfterRefusal: nothing, changeAfterRefusal: one })
    expect(costs[1]).toEqual(costs[0])
  })

  test("an entry batch that moves no field of its chat's row is no news", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("works"); store.start("works"); store.say("works", "e1") })
    expect(await f.check()).toBe("whole")
    f.chats.write((store) => { store.say("works", "e2") })
    expect(await f.check()).toBeUndefined()
    expect(f.held()).toEqual(await f.fresh())
  })

  // A page of a store that is not in the file cache costs a disk read for each
  // of its rows, and the whole page holds the thread of every other reader.
  test("the first read scans creations once in bounded pages, and catch-up keeps small pages", async () => {
    const taken: StateRequest[] = []
    const f = closedProject(countedRead(taken))
    f.chats.write((store) => { for (let index = 0; index < 600; index += 1) store.create(`chat-${index}`) })
    await f.check()
    expect(f.rows.size).toBe(600)
    expect(factsRead(taken)).toBe(600)
    expect(Math.max(...taken.map((request) => request.facts))).toBeLessThanOrEqual(256)
    taken.length = 0
    f.chats.write((store) => { for (let index = 0; index < 150; index += 1) store.rename(`chat-${index}`, `Title ${index}`) })
    expect(await f.check()).toBe("changed")
    expect(factsRead(taken)).toBe(150)
    expect(Math.max(...taken.map((request) => request.facts))).toBeLessThanOrEqual(64)
  })

  test("a rewrite in place, a deleted aggregate, and a replaced store are read again from the start", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one"); store.rename("one", "Before"); store.create("two") })
    await f.check()
    f.chats.sql("update event set payload = replace(payload, 'Before', 'After') where type = 'session.label.updated'")
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["After", "two"])
    f.chats.write((store) => { store.store.deleteAggregate("session:two") })
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["After"])
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${f.chats.file}${suffix}`, { force: true })
    f.chats.write((store) => { for (const id of ["a", "b", "c", "d"]) store.create(id) })
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["a", "b", "c", "d"])
  })

  test("a caller whose list the reader does not hold gets the whole list", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one") })
    await f.check()
    f.newWorker()
    expect(await f.check()).toBe("whole")
    // An answer that was lost leaves the caller at the version before it.
    f.chats.write((store) => { store.create("two") })
    await f.lostAnswer()
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["one", "two"])
  })

  test("a stop after the position that the caller holds is announced, and one before it is not", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("before"); store.start("before"); store.stop("before", "old") })
    await f.check()
    expect(f.rows.get("before")).not.toHaveProperty("announcedStop")
    f.newWorker()
    f.chats.write((store) => { store.create("after"); store.start("after"); store.stop("after", "new") })
    await f.check()
    expect(f.rows.get("after")).toMatchObject({ announcedStop: "new", stopped: { stopKey: "new" } })
    expect(f.rows.get("before")).not.toHaveProperty("announcedStop")
  })

  test("a folder with no store has no chats, and a folder that is gone says so", async () => {
    const f = closedProject()
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual([])
    expect(await f.check()).toBeUndefined()
    f.chats.write((store) => { store.create("first") })
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["first"])
    rmSync(f.projectRoot, { recursive: true, force: true })
    expect(await f.check()).toBe("project-gone")
  })

  test("a store left in WAL mode with no side files still lists its chats, and no byte of it changes", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one"); store.ask("one", "q1") })
    f.chats.leaveInWalMode()
    const before = readFileSync(f.chats.file)
    expect(await f.check()).toBe("whole")
    expect(f.rows.get("one")).toMatchObject({ question: { line: "Continue?" } })
    expect(readFileSync(f.chats.file).equals(before)).toBe(true)
  })

  // Windows keeps the shared memory of a killed owner mapped for a moment.
  test("a disk I/O error is tried again at the next checks, and its own reason shows only once it lasts", async () => {
    let failing = false
    const f = closedProject((file, read, options) => {
      if (failing) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_TRUNCATE" })
      return readEventStoreFile(file, read, options)
    })
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    f.chats.write((store) => { store.say("one", "e1") })
    failing = true
    expect(await f.check()).toBe("deferred")
    failing = false
    expect(await f.check()).toBe("changed")
    f.chats.write((store) => { store.say("one", "e2") })
    failing = true
    for (let check = 1; check < 10; check += 1) expect(await f.check()).toBe("deferred")
    expect(await f.news()).toEqual({ kind: "unreadable", reason: "disk I/O error" })
    failing = false
    expect(await f.check()).toBe("whole")
  })

  // The feed records once that the chats are unreadable, and each check meets the damage again.
  test("a read from the start that fails, or that is short, writes no record at the default level, and a damaged store is read again only once it changed", async () => {
    const log = Log.create({ service: "closed-project-chats" })
    using info = spyOn(log, "info")
    using warn = spyOn(log, "warn")
    using error = spyOn(log, "error")
    let damaged = true
    let opened = 0
    const f = closedProject((file, read, options) => {
      opened += 1
      const result = readEventStoreFile(file, read, options)
      if (damaged && storeRows(result) > 0) throw Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" })
      return result
    })
    f.chats.write((store) => { store.create("one") })
    const opens = new Set<number>()
    for (let check = 0; check < 3; check += 1) {
      expect(await f.news()).toEqual({ kind: "unreadable", reason: "database disk image is malformed" })
      opens.add(opened)
    }
    expect(opens.size).toBe(1)
    damaged = false
    f.chats.write((store) => { store.create("two") })
    expect(await f.check()).toBe("whole")
    expect([info, warn, error].flatMap((level) => level.mock.calls)).toEqual([])
  })

  test("a store file that is a link is refused as an open refuses it, and no chat of the other store is listed", async () => {
    const other = closedProject()
    other.chats.write((store) => { store.create("foreign") })
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = closedProject()
      f.chats.write((store) => { store.create("own") })
      expect(await f.check()).toBe("whole")
      rmSync(`${f.chats.file}${suffix}`, { force: true })
      symlinkSync(other.chats.file, `${f.chats.file}${suffix}`)
      expect(await f.news()).toEqual({ kind: "unreadable", reason: expect.stringContaining(`flywheel.sqlite${suffix}`) })
      expect(f.titles()).toEqual(["own"])
    }
  })

  test("a store that another process holds for a moment is tried again, and one of a newer release is unreadable with the update as its remedy", async () => {
    let refusals = 2
    const f = closedProject((file, read, options) => {
      if (refusals > 0) {
        refusals -= 1
        throw Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" })
      }
      return readEventStoreFile(file, read, options)
    })
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    expect(refusals).toBe(0)
    f.chats.sql("pragma user_version = 99")
    expect(await f.news()).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("Update Flywheel with `flywheel update`") })
    f.chats.sql("pragma user_version = 2")
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["one"])
  })

  // Each statement of a store that another process has open sees its own commit.
  test("a fact that lands between two statements of a check is folded by the next check", async () => {
    let between: (() => void) | undefined
    const f = closedProject((file, read, options) => readEventStoreFile(file, (store) => read({
      ...store,
      foldEvidence(scope, at) {
        const evidence = store.foldEvidence(scope, at)
        const land = between
        between = undefined
        land?.()
        return evidence
      },
    }), options))
    f.chats.write((store) => { store.create("one"); store.start("one") })
    expect(await f.check()).toBe("whole")
    const held = createSqliteEventStore(f.chats.file)
    try {
      f.chats.write((store) => { store.rename("one", "Renamed") })
      between = () => { f.chats.write((store) => { store.stop("one", "answer") }) }
      expect(await f.check()).toBe("changed")
      expect(between).toBeUndefined()
      expect(f.rows.get("one")).toMatchObject({ title: "Renamed" })
      expect(await f.check()).toBe("changed")
      expect(f.rows.get("one")).toMatchObject({ announcedStop: "answer" })
      expect(f.held()).toEqual(await f.fresh())
    } finally { held.close() }
  })

  test("a journal that a crash left says how to repair it, and the next open does", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    f.chats.write((store) => { store.say("one", "e1") })
    const db = new Database(f.chats.file)
    db.exec("begin immediate")
    db.exec("update event set timestamp = timestamp + 1")
    const journal = readFileSync(`${f.chats.file}-journal`)
    db.exec("rollback")
    db.close()
    writeFileSync(`${f.chats.file}-journal`, journal)
    for (let check = 1; check < 10; check += 1) expect(await f.check()).toBe("deferred")
    expect(await f.news()).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("Open the project to repair it.") })
    f.chats.write(() => {})
    expect(await f.check()).toBe("whole")
    expect(f.titles()).toEqual(["one"])
  })

  test("a store that this process owns is not read while it is open, and is never called unreadable", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    f.chats.write((store) => { store.rename("one", "Renamed") })
    const owned = acquireProjectStateGeneration(openContainedDirectory(f.projectRoot, [".flywheel"])).downgrade()
    const store = createSqliteEventStore(f.chats.file)
    try {
      store.append({ aggregateId: "session:one", sessionId: "one", type: "test.fact", version: 1, actor: "flywheel", timestamp: 1, payload: {} })
      expect(existsSync(`${f.chats.file}-wal`)).toBe(true)
      // One check more than a store of another process may stay busy.
      for (let check = 0; check < 11; check += 1) expect(await f.check()).toBe("deferred")
    } finally {
      store.close()
      owned.release()
    }
    expect(await f.check()).toBe("changed")
    expect(f.titles()).toEqual(["Renamed"])
  })

  test("a chat whose facts cannot be decoded stays out and hides no other chat", async () => {
    using warn = spyOn(Log.create({ service: "unread-chats-projection" }), "warn")
    const f = closedProject()
    f.chats.write((store) => { store.create("good"); store.create("damaged") })
    f.chats.sql("update event set payload = '{\"kind\":\"chat\"}' where type = 'session.created' and session_id = 'damaged'")
    await f.check()
    expect(f.titles()).toEqual(["good"])
    expect(warn.mock.calls.flat().join(" ")).not.toContain("payload")
  })
})

describe("a closed project beside another system", () => {
  test("is never read while an owner there may have it open: the chats that were listed stay, and one that was never read says why", async () => {
    let opened = 0
    const read: typeof readEventStoreFile = (file, run, options) => { opened += 1; return readEventStoreFile(file, run, options) }
    const known = closedProject(read)
    const unknown = closedProject(read)
    for (const f of [known, unknown]) f.chats.write((store) => { store.create("one") })
    expect(await known.check()).toBe("whole")
    opened = 0
    const owners = [known, unknown].map((f) => {
      f.chats.write((store) => { store.rename("one", "Renamed") })
      return recordOwnerElsewhere(f.projectRoot)
    })
    const files = () => readdirSync(join(known.projectRoot, ".flywheel")).sort()
    const before = files()
    for (let check = 0; check < 12; check += 1) {
      expect(await known.answer()).toEqual({ projectRoot: known.projectRoot, holder: "another-system", chats: { kind: "deferred" } })
      expect(await unknown.answer()).toEqual({ projectRoot: unknown.projectRoot, holder: "another-system", chats: { kind: "unreadable", reason: "Flywheel on another system, such as a container, may have the project open." } })
    }
    expect(known.titles()).toEqual(["one"])
    expect(opened).toBe(0)
    expect(files()).toEqual(before)

    for (const owner of owners) rmSync(owner)
    expect(await known.check()).toBe("changed")
    expect(await unknown.check()).toBe("whole")
    expect([known.titles(), unknown.titles()]).toEqual([["Renamed"], ["Renamed"]])
  })

  test("stops a read that an owner there came before, and keeps the chats", async () => {
    let arrive = (): void => {}
    const f = closedProject((file, read, options) => { arrive(); return readEventStoreFile(file, read, options) })
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    f.chats.write((store) => { store.rename("one", "Renamed") })
    // The other one opens between the look at the holders and the record of this reader.
    const lock = spyOn(locks, "registerSharedHolderIn").mockImplementationOnce((directory, gateName) => {
      recordOwnerElsewhere(f.projectRoot)
      return { gateName, owner: "never-published" }
    })
    arrive = () => expect.unreachable("the store was opened")
    try {
      expect(await f.answer()).toEqual({ projectRoot: f.projectRoot, holder: "another-system", chats: { kind: "deferred" } })
    } finally {
      lock.mockRestore()
    }
    expect(f.titles()).toEqual(["one"])
  })

  test("reads an unchanged store again once the disk that had no room for the reader's record has some", async () => {
    const f = closedProject()
    f.chats.write((store) => { store.create("one") })
    const full = spyOn(locks, "registerSharedHolderIn").mockImplementation(() => { throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }) })
    try {
      expect(await f.news()).toEqual({ kind: "unreadable", reason: "no space left on device" })
    } finally {
      full.mockRestore()
    }
    expect(await f.check()).toBe("whole")
  })

  test("counts there as a holder for as long as it reads, and here as none", async () => {
    const seen: (string | undefined)[][] = []
    const f = closedProject((file, read, options) => {
      seen.push([onAnotherSystem(() => projectHolder(projectStateDir(f.projectRoot))), projectHolder(projectStateDir(f.projectRoot))])
      return readEventStoreFile(file, read, options)
    })
    f.chats.write((store) => { store.create("one") })
    expect(await f.check()).toBe("whole")
    expect(seen.length).toBeGreaterThan(1)
    expect(new Set(seen.map(String))).toEqual(new Set(["another-system,"]))
    expect(onAnotherSystem(() => projectHolder(projectStateDir(f.projectRoot)))).toBeUndefined()
  })
})

describe("the closed projects that the feed follows", () => {
  test("a check of stores that nobody changed opens none and writes nothing, and a change of one reads that one alone", async () => {
    const opened: string[] = []
    const projects = createClosedProjects("/scratch/account", (project, signal) => createClosedProjectChats(project, signal, (file, read, options) => {
      opened.push(project.projectRoot)
      return readEventStoreFile(file, read, options)
    }))
    const all = Array.from({ length: 6 }, () => closedProject())
    for (const f of all) f.chats.write((store) => { store.create("one") })
    // One was left by a process that was killed, so its log is still there.
    const killed = createSqliteEventStore(all[1]!.chats.file)
    all[1]!.chats.write((store) => { store.rename("one", "In the log") })
    const requests = new Map<string, ClosedChatsRequest>(all.map(({ projectRoot }) => [projectRoot, ask(projectRoot)]))
    const checkAll = async () => {
      const answers: ClosedChatsAnswer[] = []
      for (let asked = [...requests.values()]; asked.length > 0;) {
        const round = await projects.read(asked)
        answers.push(...round.filter(({ chats }) => chats.kind !== "reading"))
        asked = round.flatMap(({ projectRoot, chats }) => chats.kind === "reading" ? [requests.get(projectRoot) ?? ask(projectRoot)] : [])
      }
      for (const { projectRoot, chats } of answers) if (chats.kind === "whole" || chats.kind === "changed") requests.set(projectRoot, { ...ask(projectRoot), version: chats.version, position: chats.position })
      return answers.map(({ projectRoot, chats }) => [projectRoot, chats.kind])
    }
    /** What a write of any kind into a state folder changes. */
    const written = () => all.map(({ projectRoot }) => {
      const state = join(projectRoot, ".flywheel")
      return [state, ...readdirSync(state).sort().map((name) => join(state, name))].map((file) => [file, statSync(file, { bigint: true }).mtimeNs])
    })
    try {
      expect(await checkAll()).toHaveLength(all.length)
      opened.length = 0
      const before = written()
      for (let check = 0; check < 20; check += 1) expect(await checkAll()).toEqual([])
      expect(opened).toEqual([])
      expect(written()).toEqual(before)

      const changed = all[3]!
      changed.chats.write((store) => { store.rename("one", "Renamed") })
      expect(await checkAll()).toEqual([[changed.projectRoot, "changed"]])
      expect(new Set(opened)).toEqual(new Set([changed.projectRoot]))
      opened.length = 0
      expect(await checkAll()).toEqual([])
      expect(opened).toEqual([])
    } finally {
      projects.dispose()
      killed.close()
    }
  })

  test("a project whose read takes long answers reading and never delays another one", async () => {
    const small = closedProject()
    small.chats.write((store) => { store.create("quick") })
    const release = Promise.withResolvers<void>()
    const large = temporary("fw-closed-large-")
    const projects = createClosedProjects("/scratch/account", (project, signal) => project.projectRoot === large
      ? async () => { await release.promise; return { projectRoot: large, chats: { kind: "whole", version: "v1", position: 1, rows: [] } } }
      : createClosedProjectChats(project, signal))
    const requests = [ask(large), ask(small.projectRoot)]
    try {
      // The feed asks again if even the small project needed more than one slice.
      let answers = await projects.read(requests)
      while (answers[1]?.chats.kind === "reading") answers = await projects.read(requests)
      expect(answers.map((answer) => answer.chats.kind)).toEqual(["reading", "whole"])
      release.resolve()
      expect((await projects.read([ask(large)])).map((answer) => answer.chats.kind)).toEqual(["whole"])
    } finally {
      release.resolve()
      projects.dispose()
    }
  })

  test("a replacement folder is reported even if the account store has not changed", async () => {
    const project = machine(temporary("fw-closed-reused-"))
    await project.addFormerChat("one")
    project.choose()
    await project.open()
    const { id } = openProject(project.userDataRoot, project.root)
    let opens = 0
    const projects = createClosedProjects(project.userDataRoot, (place, signal) => createClosedProjectChats(place, signal, (file, read, options) => {
      opens += 1
      return readEventStoreFile(file, read, options)
    }))
    try {
      const request = { id, projectRoot: project.root }
      let chats = (await projects.read([request]))[0]?.chats
      while (chats?.kind === "reading") chats = (await projects.read([request]))[0]?.chats
      if (chats?.kind !== "whole") throw new Error("no whole list")
      renameSync(project.root, `${project.root}-moved`)
      mkdirSync(project.root)
      opens = 0
      expect(await projects.read([{ ...request, position: chats.position, version: chats.version }])).toEqual([{ projectRoot: project.root, chats: { kind: "project-gone" } }])
      expect(opens).toBe(0)
    } finally { projects.dispose() }
  })

  test("a project between the two places of its data is never one without chats: its rows stand, and after a cut move the list says how to repair it", async () => {
    const project = machine(temporary("fw-closed-cut-"))
    const chat = await project.addFormerChat("one")
    const { id } = openProject(project.userDataRoot, project.root)
    const projects = createClosedProjects(project.userDataRoot)
    const news = async (request: ClosedChatsRequest): Promise<ClosedChatsAnswer["chats"] | undefined> => {
      for (;;) {
        const chats = (await projects.read([request]))[0]?.chats
        if (chats?.kind !== "reading") return chats
      }
    }
    try {
      const listed = await news({ id, projectRoot: project.root })
      if (listed?.kind !== "whole") throw new Error("no whole list")
      expect(listed.rows.map((row) => row.id)).toEqual([chat])
      const { version, position } = listed
      const held: ClosedChatsRequest = { id, projectRoot: project.root, version, position }

      project.choose()
      await expect(project.settle({ step: cutAt("name") })).rejects.toBeInstanceOf(Cut)
      for (let check = 1; check < 10; check += 1) expect(await news(held)).toEqual({ kind: "deferred" })
      expect(await news(held)).toMatchObject({ kind: "unreadable", reason: expect.stringContaining("Open the project to repair it.") })

      await project.open()
      const restored = await news({ id, projectRoot: project.root, position })
      expect(restored).toMatchObject({ kind: "whole", rows: [{ id: chat }] })
      if (restored?.kind !== "whole") throw new Error("no restored list")
      rmSync(project.root, { recursive: true })
      expect(await news({ id, projectRoot: project.root, position: restored.position, version: restored.version })).toEqual({ kind: "project-gone" })
    } finally { projects.dispose() }
  })

  test("a release stops a read between two statements and leaves the store as it was", async () => {
    const f = closedProject()
    f.chats.write((store) => { for (let index = 0; index < 600; index += 1) store.create(`chat-${index}`) })
    let statements = 0
    let ended: Promise<unknown> | undefined
    const projects = createClosedProjects("/scratch/account", (project, signal) => {
      const check = createClosedProjectChats(project, signal, (file, read, options) => {
        statements += 1
        if (statements === 2) projects.release(project.projectRoot)
        return readEventStoreFile(file, read, options)
      })
      return (request) => {
        const answer = check(request)
        ended = answer
        return answer
      }
    })
    // On a slow disk the request can end before the second statement.
    expect((await projects.read([ask(f.projectRoot)])).filter(({ chats }) => chats.kind !== "reading")).toEqual([])
    expect(await ended).toBeUndefined()
    expect(statements).toBe(2)
    expect(existsSync(`${f.chats.file}-wal`)).toBe(false)
    const db = new Database(f.chats.file, { readonly: true })
    try { expect(db.query("pragma integrity_check").get()).toEqual({ integrity_check: "ok" }) } finally { db.close() }
  })
})
