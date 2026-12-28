import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { resolveSessionSummaryDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import type { readEventStoreFile } from "../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { factsRead, type StateRequest } from "../../../../helpers/state-requests.js"
import { buildSummary, byId, closedProject as closedProjectAt, countedRead, edit } from "./_closed-project-fixture.js"

const temporary = temporaryDirectories()
const closedProject = (readStore?: typeof readEventStoreFile) => closedProjectAt(temporary("fw-closed-"), readStore)

describe("the changed lines of a closed project's chats", () => {
  const lines = (f: ReturnType<typeof closedProject>) => byId(f.rows.values()).map(({ id, diffStats }) => [id, diffStats && `+${diffStats.added} ~${diffStats.modified} -${diffStats.removed}`])

  test("are those of the summary index and every edit since, of the chat alone, and no byte of the index changes", async () => {
    const f = closedProject()
    f.chats.write((store) => {
      for (const id of ["edits", "reads"]) store.create(id)
      store.create("agent", "subagent")
      edit(store, "edits", 5, 2)
      edit(store, "agent", 70, 0)
    })
    await buildSummary(f)
    f.chats.write((store) => { edit(store, "edits", 1, 0) })
    const file = resolveSessionSummaryDbFile(projectStateDir(f.projectRoot))
    const before = readFileSync(file)
    const beside = readdirSync(join(f.projectRoot, ".flywheel")).toSorted()
    expect(await f.check()).toBe("whole")
    expect(lines(f)).toEqual([["edits", "+4 ~2 -0"], ["reads", undefined]])
    f.chats.write((store) => { edit(store, "reads", 0, 3) })
    expect(await f.news()).toMatchObject({ kind: "changed", rows: [{ id: "reads" }], removed: [] })
    expect(lines(f)).toEqual([["edits", "+4 ~2 -0"], ["reads", "+0 ~0 -3"]])
    expect(f.held()).toEqual(await f.fresh())
    f.chats.write((store) => { edit(store, "agent", 1, 0) })
    expect(await f.check()).toBeUndefined()
    // An edit that cannot be read leaves the counts of its chat unknown.
    f.chats.sql("update event set payload = '{}' where type = 'file.artifact.recorded' and session_id = 'reads'")
    expect(await f.check()).toBe("whole")
    expect(lines(f)).toEqual([["edits", "+4 ~2 -0"], ["reads", undefined]])
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(readdirSync(join(f.projectRoot, ".flywheel")).toSorted()).toEqual(beside)
  })

  test("cost one statement of a current index whatever was edited before, and without one no edit of an agent, and a later edit costs itself alone", async () => {
    const cost = async (edits: number, agentEdits: number, indexed: boolean) => {
      const taken: StateRequest[] = []
      const f = closedProject(countedRead(taken))
      const editors = Array.from({ length: edits + agentEdits }, (_, made) => made < edits ? "edits" : "agent")
      f.chats.write((store) => { store.create("edits"); store.create("agent", "subagent"); for (const id of editors) edit(store, id, 1, 0) })
      if (indexed) await buildSummary(f)
      await f.check()
      expect(lines(f)).toEqual([["edits", `+${edits} ~0 -0`]])
      const first = factsRead(taken.splice(0))
      f.chats.write((store) => { edit(store, "edits", 1, 0) })
      expect(await f.check()).toBe("changed")
      expect(lines(f)).toEqual([["edits", `+${edits + 1} ~0 -0`]])
      return { first, later: factsRead(taken) }
    }
    const [few, many, without, manyOfAgents, manyWithout] = await Promise.all([cost(3, 3, true), cost(100, 100, true), cost(3, 3, false), cost(3, 100, false), cost(100, 3, false)])
    expect([many, manyOfAgents]).toEqual([few, without])
    expect([few.later, without.later, manyWithout.later]).toEqual([1, 1, 1])
  })

  test("are folded from the store while no index can say, and an edit that cannot be read costs its own chat alone", async () => {
    const f = closedProject()
    f.chats.write((store) => { for (const id of ["edits", "reads"]) { store.create(id); edit(store, id, 1, 0); edit(store, id, 4, 2) } })
    await buildSummary(f)
    f.chats.sql("update event set payload = '{}' where position = (select max(position) from event where session_id = 'reads')")
    const file = resolveSessionSummaryDbFile(projectStateDir(f.projectRoot))
    const inIndex = (statement: string) => { const db = new Database(file); try { db.exec(statement) } finally { db.close() } }
    for (const unusable of [
      // Of a store that had more facts than this one.
      () => { inIndex("update session_summary_watermark set position = 1000; update session_summary_local set diff_added = 900") },
      // In a rebuild.
      () => { inIndex("update session_summary_watermark set position = 0; create table session_summary_last_known (session_id text primary key)") },
      // Of a release before v0.1.7.
      () => { inIndex("drop table session_summary_last_known; drop view session_summary_totals; alter table session_summary_local drop column diff_added") },
      () => { for (const suffix of ["-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true }); writeFileSync(file, "no database") },
      () => { rmSync(file) },
    ]) {
      unusable()
      f.newWorker()
      expect(await f.check()).toBe("whole")
      expect(lines(f)).toEqual([["edits", "+3 ~2 -0"], ["reads", undefined]])
    }
    expect(existsSync(file)).toBe(false)
  })
})
