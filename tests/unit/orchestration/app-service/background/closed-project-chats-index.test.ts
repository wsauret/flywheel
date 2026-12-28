import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { copyFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { openProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { readEventStoreFile } from "../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { createClosedProjectChats } from "../../../../../src/orchestration/app-service/background/closed-project-chats.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { factsRead, type StateRequest } from "../../../../helpers/state-requests.js"
import { ask, closedProject, inOwnFolder, countedRead, edit, buildSummary, storeRows } from "./_closed-project-fixture.js"

const temporary = temporaryDirectories()

describe("the closed project list after a restart", () => {
  test("reads only the tail and judges stops against the caller, not the saved list", async () => {
    const path = join(temporary("fw-account-"), "index.sqlite")
    const taken: StateRequest[] = []
    const cache = openProjectionFoldCache(path, null)
    const f = closedProject(temporary("fw-closed-"), countedRead(taken), cache)
    f.chats.write((s) => {
      for (const id of ["stops", "asks", "edits", "reads"]) s.create(id)
      s.rename("edits", "Typed", true)
      s.ask("asks", "first")
      s.ask("asks", "second", "Again?")
      s.start("stops")
      s.start("reads")
      s.say("reads", "message")
      s.stop("reads", "answer")
      edit(s, "edits", 4, 2)
    })
    try { expect(await f.check()).toBe("whole") } finally { await cache.close() }
    const restarted = openProjectionFoldCache(path, null)
    try {
      const { projectRoot } = f
      const read = (position?: number) => createClosedProjectChats(inOwnFolder(projectRoot), new AbortController().signal, countedRead(taken), restarted)({ ...ask(projectRoot), position })
      taken.length = 0
      expect((await read())?.chats).toMatchObject({ kind: "whole", rows: [...f.rows.values()] })
      expect(factsRead(taken)).toBe(0)
      f.chats.write((s) => {
        s.answer("asks", "first")
        edit(s, "edits", 2, 1)
        s.rename("edits", "Generated")
        s.read("reads", "answer")
        s.stop("stops", "new")
      })
      const answer = (await read())?.chats
      expect(factsRead(taken)).toBe(5)
      if (answer?.kind !== "whole") throw new Error("missing list")
      expect(answer.rows).toEqual(expect.arrayContaining(await f.fresh()))
      expect(answer.rows.find((row) => row.id === "asks")?.question?.line).toBe("Again?")
      expect((await read(answer.position - 1))?.chats).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ id: "stops", announcedStop: "new" })]) })
    } finally { await restarted.close() }
  })

  test("coalesces catch-up writes and never carries live announcements into a new baseline", async () => {
    const cache = openProjectionFoldCache(join(temporary("fw-account-"), "index.sqlite"), null, { afterFacts: 2, quietMs: 0 })
    const written = Promise.withResolvers<void>()
    const saved: number[] = []
    const taken: StateRequest[] = []
    const f = closedProject(temporary("fw-closed-"), countedRead(taken), {
      ...cache,
      slot(...args) {
        const slot = cache.slot(...args)
        return { ...slot, async save(fold) {
          const ok = await slot.save(fold)
          if (ok) saved.push(fold.position)
          if (saved.length === 2) written.resolve()
          return ok
        } }
      },
    })
    try {
      f.chats.write((s) => { s.create("one") })
      await f.check()
      f.chats.write((s) => { s.start("one") })
      await f.check()
      expect(saved).toEqual([1])
      f.chats.write((s) => { s.stop("one", "answer") })
      await f.check()
      expect(f.rows.get("one")?.announcedStop).toBe("answer")
      await written.promise
      taken.length = 0
      f.newWorker()
      expect(await f.check()).toBe("whole")
      expect(f.rows.get("one")).not.toHaveProperty("announcedStop")
      expect(factsRead(taken)).toBe(0)
      expect(saved).toEqual([1, 3])
    } finally { await cache.close() }
  })

  test.each(["anchor_id = 'other'", "read_position = 999", "state = x'00'"])("a damaged index never prevents a fresh read: %s", async (damage) => {
    const path = join(temporary("fw-account-"), "index.sqlite")
    const taken: StateRequest[] = []
    const cache = openProjectionFoldCache(path, null)
    const f = closedProject(temporary("fw-closed-"), countedRead(taken), cache)
    try {
      f.chats.write((s) => { s.create("old") })
      expect(await f.check()).toBe("whole")
      const db = new Database(path)
      try { db.exec(`update fold set ${damage}`) } finally { db.close() }
      taken.length = 0
      f.newWorker()
      expect(await f.check()).toBe("whole")
      expect(f.titles()).toEqual(["old"])
      expect(factsRead(taken)).toBeGreaterThan(0)
      f.newWorker()
      taken.length = 0
      expect(await f.check()).toBe("whole")
      expect(factsRead(taken)).toBe(0)
    } finally { await cache.close() }
  })

  test.each(["rewrite", "replace"])("rejects a prior diff seed on %s, even at the same head and anchor", async (change) => {
    const cache = openProjectionFoldCache(join(temporary("fw-account-"), "index.sqlite"), null)
    try {
      const f = closedProject(temporary("fw-closed-"), undefined, cache)
      f.chats.write((s) => { s.create("edits"); edit(s, "edits", 4, 0); s.create("anchor") })
      await buildSummary(f)
      expect(await f.check()).toBe("whole")
      f.chats.sql(`update event set payload = replace(payload, '"addedLines":4', '"addedLines":7') where type = 'file.artifact.recorded'`)
      if (change === "replace") {
        f.chats.sql("delete from event_rewrite")
        const file = f.chats.file
        copyFileSync(file, `${file}.copy`)
        renameSync(`${file}.copy`, file)
      }
      f.newWorker()
      expect(await f.check()).toBe("whole")
      expect(f.rows.get("edits")?.diffStats?.added).toBe(7)
    } finally { await cache.close() }
  })

  test("never returns or saves a list rewritten during a page read", async () => {
    const cache = openProjectionFoldCache(join(temporary("fw-account-"), "index.sqlite"), null)
    try {
      let rewrite: (() => void) | undefined
      const f = closedProject(temporary("fw-closed-"), (file, read, options) => {
        const value = readEventStoreFile(file, read, options)
        if (storeRows(value)) { rewrite?.(); rewrite = undefined }
        return value
      }, cache)
      f.chats.write((s) => { s.create("one") })
      rewrite = () => f.chats.sql(`update event set payload = replace(payload, '"label":"one"', '"label":"two"') where type = 'session.created'`)
      expect(await f.check()).toBe("deferred")
      f.newWorker()
      expect(await f.check()).toBe("whole")
      expect(f.titles()).toEqual(["two"])
    } finally { await cache.close() }
  })
})
