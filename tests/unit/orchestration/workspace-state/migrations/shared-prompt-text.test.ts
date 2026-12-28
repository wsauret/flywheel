import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { planSessionContent } from "../../../../../src/infra/substrate/session-content.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import type { EventStoreAppend, StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { planDeletedSessionErase } from "../../../../../src/orchestration/session/persistence/storage/deleted-session-erase.js"
import { sharedPromptTextWriter, SHARED_PROMPT_TEXT_PASS_ID, SHARED_PROMPT_TEXT_STEP, sharePromptText } from "../../../../../src/orchestration/workspace-state/migrations/shared-prompt-text.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { canonicalTestDirectory, projectFolders, temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { promptAssembled, promptFixed, section, SEPARATOR, sharedTextOf, storeInline, toolSurface } from "../../../../helpers/shared-prompt-facts.js"
import { finalizeTestSessionDeletion } from "../../session/_session-manager-fixtures.js"

const temporary = temporaryDirectories()

const PROMPT = [section("core"), "short", section("agents")].join(SEPARATOR)
const FIXED = [section("core"), [section("agents"), section("import")].join(SEPARATOR)]

/** The three facts of one session as every release up to v0.1.7 stored them. */
const sessionFacts = (sessionId: string): EventStoreAppend[] => [promptFixed(sessionId, FIXED), promptAssembled(sessionId, `${sessionId}-1`, PROMPT), toolSurface(sessionId, `${sessionId}-1`)]

/** A project whose store holds `facts` inline, as an older release wrote them. */
function projectWith(facts: readonly EventStoreAppend[]) {
  const projectRoot = canonicalTestDirectory(temporary("flywheel-shared-prompts-"))
  prepareWorkspaceState(testDirectories(projectRoot)).generation.release()
  const dbFile = resolveEventStoreDbFile(projectStateDir(projectRoot))
  const store = createSqliteEventStore(dbFile)
  store.appendBatch(facts)
  store.close()
  onDb(dbFile, (db) => { storeInline(db, factsOf(dbFile)) })
  return { projectRoot, dbFile }
}

/** Stores more facts of another family than one search covers. */
function appendOneSearch(dbFile: string): void {
  onDb(dbFile, (db) => {
    db.exec(`with recursive n(i) as (select 0 union all select i + 1 from n where i < 10000)
      insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload)
      select 'later-' || i, 'session:one', 100 + i, 'test.later', 1, 1, 'agent', 'one', '{}' from n`)
  })
}

function onDb<T>(dbFile: string, work: (db: Database) => T): T {
  using db = new Database(dbFile)
  return work(db)
}

/** The whole pass, as an exclusive owner of the store runs it. */
const share = ({ dbFile }: { readonly dbFile: string }) => sharePromptText(dbFile, sharedPromptTextWriter(dbFile), {})

/** What a reader receives for each fact that is not maintenance evidence. */
function factsOf(dbFile: string): StoredFact[] {
  const store = createSqliteEventStore(dbFile)
  try {
    return store.read({}).filter(({ aggregateId }) => aggregateId !== "workspace")
  } finally {
    store.close()
  }
}

const versionsOf = (dbFile: string) => onDb(dbFile, (db) => db.query<{ type: string; version: number }, []>("select type, version from event where aggregate_id <> 'workspace' order by position").all().map(({ type, version }) => `${type}@${version}`))
const evidenceOf = (dbFile: string) => onDb(dbFile, (db) => db.query<{ payload: string }, []>("select payload from event where type = 'workspace.facts.migrated' order by position").all().map(({ payload }) => JSON.parse(payload)))
const STORED = ["conversation.prompt.fixed@2", "prompt.assembled@6", "tool_surface.selected@6"]
const INLINE = ["conversation.prompt.fixed@1", "prompt.assembled@5", "tool_surface.selected@5"]

describe("the move of inline prompt text to the shared text store", () => {
  test("rewrites the three families once, and every fact reads as it did before, byte for byte", async () => {
    const project = projectWith([...sessionFacts("one"), ...sessionFacts("two")])
    const { dbFile } = project
    const before = JSON.stringify(factsOf(dbFile))
    const inlineBytes = onDb(dbFile, (db) => db.query<{ bytes: number }, []>("select sum(octet_length(payload)) as bytes from event").get()!.bytes)
    expect(versionsOf(dbFile)).toEqual([...INLINE, ...INLINE])

    const rewritten = await share(project)
    expect(versionsOf(dbFile)).toEqual([...STORED, ...STORED])
    expect(JSON.stringify(factsOf(dbFile))).toBe(before)
    const storedBytes = onDb(dbFile, (db) => db.query<{ bytes: number }, []>("select sum(octet_length(payload)) as bytes from event where aggregate_id <> 'workspace'").get()!.bytes)
    expect(rewritten).toEqual({ rows: 6, bytesRemoved: inlineBytes - storedBytes })
    expect(evidenceOf(dbFile)).toEqual([{ migrationId: SHARED_PROMPT_TEXT_PASS_ID, factTypes: STORED.map((name) => name.split("@")[0]!), repaired: 6 }])
    const shared = onDb(dbFile, sharedTextOf)
    expect(shared.texts).toHaveLength(4)
    expect(shared).toMatchObject({ names: { length: 8 }, unnamed: 0 })

    expect(await share(project)).toEqual({ rows: 0, bytesRemoved: 0 })
    expect(evidenceOf(dbFile)).toHaveLength(1)
  })

  test("leaves a fact without shareable text, one that does not read, and one that would not restore its bytes", async () => {
    const project = projectWith([promptAssembled("s", "hash-only", undefined, PROMPT), promptFixed("s", ["short"]), ...sessionFacts("s")])
    const { dbFile } = project
    const change = (position: number, payload: string) => onDb(dbFile, (db) => { db.query("update event set payload = ? where position = ?").run(payload, position) })
    const rowsOf = () => onDb(dbFile, (db) => db.query("select * from event where aggregate_id <> 'workspace' order by position").all())
    // Not JSON, a body that the family refuses, and spaces that no restore would write again.
    change(3, `{"parts":[{"text":"${"x".repeat(200)}"}]`)
    change(4, JSON.stringify({ ...promptAssembled("s", "s-1", PROMPT).payload, unknownField: true }))
    change(5, JSON.stringify(toolSurface("s", "s-1").payload, null, 1))
    const before = rowsOf()
    expect(await share(project)).toEqual({ rows: 0, bytesRemoved: 0 })
    expect(rowsOf()).toEqual(before)
    expect(onDb(dbFile, sharedTextOf).texts).toEqual([])
  })

  test("no open of the project runs it", () => {
    const project = projectWith(sessionFacts("one"))
    const { dbFile } = project
    prepareWorkspaceState(testDirectories(project.projectRoot)).generation.release()
    expect(versionsOf(dbFile)).toEqual(INLINE)
  })

  test("rewrites the deleted chats that a checkout of Flywheel's own source keeps", async () => {
    const project = projectWith([])
    writeFileSync(join(project.projectRoot, "package.json"), JSON.stringify({ name: "flywheel-tui" }))
    const { dbFile } = project
    const store = createSqliteEventStore(dbFile)
    const manager = createSessionManager({ ...projectFolders(project.projectRoot), executionCwd: project.projectRoot, store })
    await manager.createChat({ id: "gone", conversationId: "gone-conversation", name: "gone" })
    store.appendBatch(sessionFacts("gone"))
    onDb(dbFile, (db) => { storeInline(db, store.read({})) })
    await finalizeTestSessionDeletion(manager, "gone")
    store.close()
    expect(planDeletedSessionErase(projectFolders(project.projectRoot))).toEqual([])
    await share(project)
    expect(versionsOf(dbFile).filter((name) => [...INLINE, ...STORED].includes(name))).toEqual(STORED)
  })

  test("beside a live project goes in steps, stops when it is withdrawn, goes on from there, and leaves held content alone", async () => {
    const sessions = Array.from({ length: 200 }, (_, index) => `s${index}`)
    const project = projectWith(sessions.flatMap(sessionFacts))
    const { dbFile } = project
    const store = createSqliteEventStore(dbFile)
    store.stageSessionContentNodes("s0", planSessionContent("staged and not named yet").nodes)
    const held = () => onDb(dbFile, (db) => ({ holds: db.query("select * from in_flight").all(), content: db.query("select * from tool_content").all() }))
    const before = { facts: JSON.stringify(factsOf(dbFile)), held: held() }

    const withdrawal = new AbortController()
    const steps: (readonly number[])[] = []
    let examinedThrough = 0
    const { rewrite, settle } = sharedPromptTextWriter(dbFile)
    const writer = {
      settle,
      async rewrite(positions: readonly number[]) {
        steps.push(positions)
        if (steps.length === 1) withdrawal.abort(new Error("work started"))
        return rewrite(positions)
      },
    }
    const onExamined = (through: number) => { examinedThrough = through }
    await expect(sharePromptText(dbFile, writer, { page: SHARED_PROMPT_TEXT_STEP, signal: withdrawal.signal, onExamined })).rejects.toThrow("work started")
    expect(steps).toHaveLength(1)
    expect(versionsOf(dbFile).filter((name) => STORED.includes(name))).toHaveLength(steps[0]!.length)
    expect(examinedThrough).toBe(steps[0]!.at(-1)!)

    const rest = await sharePromptText(dbFile, writer, { page: SHARED_PROMPT_TEXT_STEP, examinedThrough, onExamined })
    expect(rest.rows).toBe(600 - steps[0]!.length)
    expect(steps.flat()).toEqual(Array.from({ length: 600 }, (_, index) => index + 1))
    expect(evidenceOf(dbFile)).toHaveLength(steps.length)
    expect(JSON.stringify(factsOf(dbFile))).toBe(before.facts)
    expect(held()).toEqual(before.held)
    // A finished project asks the writer nothing.
    steps.length = 0
    expect(await sharePromptText(dbFile, writer, {})).toEqual({ rows: 0, bytesRemoved: 0 })
    expect(steps).toEqual([])
    store.close()
  })

  test("a run cut between two searches goes on before the first fact that it found and did not rewrite", async () => {
    const project = projectWith(sessionFacts("one"))
    const { dbFile } = project
    appendOneSearch(dbFile)
    const store = createSqliteEventStore(dbFile)
    store.appendBatch(sessionFacts("two"))
    store.close()
    onDb(dbFile, (db) => { storeInline(db, factsOf(dbFile).filter(({ type }) => type !== "test.later")) })

    const withdrawal = new AbortController()
    const examined: number[] = []
    const cut = sharePromptText(dbFile, sharedPromptTextWriter(dbFile), {
      signal: withdrawal.signal,
      onExamined: (through) => {
        examined.push(through)
        withdrawal.abort(new Error("work started"))
      },
    })
    await expect(cut).rejects.toThrow("work started")
    expect(examined).toEqual([0])
    expect(evidenceOf(dbFile)).toEqual([])

    expect(await sharePromptText(dbFile, sharedPromptTextWriter(dbFile), { examinedThrough: examined[0]! })).toMatchObject({ rows: 6 })
    expect(evidenceOf(dbFile)).toMatchObject([{ repaired: 6 }])
  })

  test("records how far it looked once that is more than one search, so a later start does not look again", async () => {
    const project = projectWith(sessionFacts("one"))
    const { dbFile } = project
    appendOneSearch(dbFile)
    const settled: number[] = []
    const { rewrite, settle } = sharedPromptTextWriter(dbFile)
    const run = () => sharePromptText(dbFile, { rewrite, settle: (examined) => { settled.push(examined); return settle(examined) } }, {})
    expect(await run()).toMatchObject({ rows: 3 })
    // The evidence of the rewrite landed above the first search, so the second one ends at it.
    expect(settled).toEqual([10_004, 10_005])
    expect(await run()).toMatchObject({ rows: 0 })
    expect(settled).toHaveLength(2)
  })
})
