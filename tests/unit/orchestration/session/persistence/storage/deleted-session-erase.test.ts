import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { projectPapercutBacklog, PAPERCUT_FACT_TYPES } from "../../../../../../src/orchestration/modules/papercuts/backlog.js"
import { createWorkflowRunReader } from "../../../../../../src/orchestration/modules/workflows/runs/run-record.js"
import { workflowRunWriter } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { promptContextOpening } from "../../../../../../src/orchestration/session/conversation-records/conversation-prompt-baseline.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { heldSessionLineage, sessionSubtree } from "../../../../../../src/orchestration/session/metadata/catalog/session-subtree.js"
import { buildSessionChildLinkedFact, buildSessionChildUnlinkedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { eraseDeletedSessions, eraseDeletedSessionsStep, planDeletedSessionErase } from "../../../../../../src/orchestration/session/persistence/storage/deleted-session-erase.js"
import { workflowAdoption, sessionAdoption, cleanupTmpRoot, finalizeTestSessionDeletion, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../../_session-manager-fixtures.js"
import { createSubagentParentRuns } from "../../../../../../src/orchestration/modules/subagents/history/parent-runs.js"
import { buildSubagentCompleted } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { migrateCompletions, migrateRunRecords } from "../../../../../../src/orchestration/modules/subagents/migrations/run-records.js"
import { appendUsage } from "../../../modules/subagents/_subagent-usage-fixture.js"
import { planSessionContent } from "../../../../../../src/infra/substrate/session-content.js"
import { releaseOneSharedText } from "../../../../../../src/infra/substrate/runtime-facts/shared-text/shared-text-store.js"
import { createSqliteEventInserter } from "../../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { promptFixed, section, sharedTextOf } from "../../../../../helpers/shared-prompt-facts.js"
import { countStatementWork } from "../../../../../helpers/statement-work.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../../../helpers/directories.js"

afterEach(cleanupTmpRoot)

interface Row {
  readonly position: number
  readonly aggregateId: string
  readonly sessionId: string
  readonly type: string
}

/** A project with one chat that a case deletes and one that it keeps. Each
 *  owns a subagent and a started, renamed workflow, and the deleted chat's
 *  subagent owns another. An independent fork of the deleted chat stays too. */
async function project() {
  const root = makeTmpDir()
  const dbPath = resolveEventStoreDbFile(projectStateDir(root))
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const runs = workflowRunWriter(deps.projectionReader, manager.commitWorkflow)
  const family = async (chat: string) => {
    await manager.createChat({ id: chat, conversationId: `${chat}-conversation`, name: chat })
    const subagent = await publishTestSubagent(manager, root, `${chat}-subagent`, chat)
    const workflow = await publishTestWorkflow(manager, { id: `${chat}-workflow`, launchedFrom: { parentSessionId: chat, conversationId: `${chat}-conversation`, toolUseId: `${chat}-launch` } })
    const member = await startTestWorkflowMember(manager, store, workflow)
    if (!await runs.update(workflow, (run) => ({ ...run, label: "Renamed" }))) throw new Error("the workflow was not renamed")
    for (const sessionId of [chat, subagent, member, member, member]) appendUsage(store, sessionId, 10, 5, 0.5)
    return { chat, subagent, workflow, member }
  }
  const doomed = await family("doomed")
  const nested = await publishTestSubagent(manager, root, "doomed-nested", doomed.subagent)
  const kept = await family("kept")
  const fork = await manager.createChatFromContext(doomed.chat, [{ kind: "user", content: "independent fork" }])
  const papercut = (sessionId: string) => {
    store.append({
      aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, type: "papercut.recorded", version: 1, actor: "agent",
      payload: { observation: `papercut of ${sessionId}`, category: "defect", conversationId: `${sessionId}-conversation`, modelRequestId: "request", toolUseId: `${sessionId}-papercut` },
    })
    const recorded = store.read({ aggregateId: `session:${sessionId}`, types: ["papercut.recorded"] }).at(-1)
    if (!recorded) throw new Error("the papercut was not recorded")
    return recorded.id
  }
  // The deleted chat wrote a memory, leaves one papercut open, and disposes one of the kept chat.
  store.append({ aggregateId: `session:${doomed.chat}`, sessionId: doomed.chat, timestamp: 1, type: "memory.written", version: 1, actor: "agent", payload: {} })
  papercut(doomed.chat)
  store.append({
    aggregateId: "project:papercuts", sessionId: doomed.chat, timestamp: 1, type: "papercut.disposed", version: 1, actor: "agent",
    payload: { recordedFactId: papercut(kept.chat), disposition: "fixed", disposingSessionId: doomed.chat },
  })
  return { root, dbPath, store, manager, doomed: { ...doomed, nested }, kept, fork, doomedIds: [...Object.values(doomed), nested] }
}

function query<T>(dbPath: string, read: (db: Database) => T): T {
  const db = new Database(dbPath)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

const rows = (dbPath: string): readonly Row[] => query(dbPath, (db) => db.query<Row, []>(
  "select position, aggregate_id as aggregateId, session_id as sessionId, type from event order by position",
).all())
const sequences = (dbPath: string) => query(dbPath, (db) => db.query("select aggregate_id, seq from event_sequence order by aggregate_id").all())
const heldBySessions = (dbPath: string, table: "tool_content" | "in_flight", ids: readonly string[]) => query(dbPath, (db) => db.query<{ n: number }, { $ids: string }>(
  `select count(*) as n from ${table} where session_id in (select value from json_each($ids))`,
).get({ $ids: JSON.stringify(ids) })?.n)

/** What the project's readers answer, each folded from the start of the store:
 *  a projection is held for its read surface, so every call makes a new one. */
async function readers(store: LocalSqliteEventStore, root: string, chat: string, fork: string) {
  const reader = { ...asAsyncEventReadSurface(store) }
  const catalog = await createSessionManager({ ...projectFolders(root), executionCwd: root, store, projectionReader: reader }).listMetadata()
  const runs = createWorkflowRunReader(reader)
  return {
    sessions: catalog.sessions.map(({ id }) => id).sort(),
    errors: catalog.errors,
    workflows: await runs.list(),
    chatWorkflows: (await runs.listForParent(chat)).map(({ workflowId }) => workflowId),
    papercuts: projectPapercutBacklog(store.read({ types: PAPERCUT_FACT_TYPES })).live.map(({ observation }) => observation),
    subtree: sessionSubtree(await heldSessionLineage(reader).replay(), chat),
    fork: store.read({ types: ["chat.entries.appended"] }).filter(({ sessionId }) => sessionId === fork).map(({ payload }) => payload),
  }
}

describe("the erase of deleted chats", () => {
  test("takes every row of a deleted chat and its owned work but the kept families, and every reader answers the same between any two rows", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    // A write that settles after the deletion can leave content and a held cell.
    query(p.dbPath, (db) => {
      db.query("insert into tool_content (session_id, sha256, content, bytes) values ($id, 'late', 'text', 4)").run({ $id: p.doomed.subagent })
      db.query("insert into in_flight (session_id, kind, key, payload) values ($id, 'late', 'cell', '{}')").run({ $id: p.doomed.subagent })
    })
    const isDoomed = (row: Row) => p.doomedIds.includes(row.sessionId)
    const before = { rows: rows(p.dbPath), sequences: sequences(p.dbPath), read: await readers(p.store, p.root, p.kept.chat, p.fork) }
    expect(before.read).toMatchObject({ errors: [], chatWorkflows: [p.kept.workflow], papercuts: ["papercut of doomed"], sessions: [p.kept.chat, p.kept.member, p.kept.subagent, p.fork].sort() })
    expect(before.read.fork).toHaveLength(1)

    let steps = 0
    const result = await eraseDeletedSessions(projectFolders(p.root), async (ids) => {
      const erased = eraseDeletedSessionsStep(p.dbPath, ids, 0)
      steps++
      expect(await readers(p.store, p.root, p.kept.chat, p.fork)).toEqual(before.read)
      return erased
    })

    const after = rows(p.dbPath)
    expect(after.filter((row) => !isDoomed(row))).toEqual(before.rows.filter((row) => !isDoomed(row)))
    const markers = ["session.deleted", "workflow.run.deleted"]
    expect(after.filter(isDoomed)).toEqual(before.rows.filter((row) => isDoomed(row) && [...markers, ...PAPERCUT_FACT_TYPES, "memory.written"].includes(row.type)))
    expect(new Set(after.filter((row) => isDoomed(row) && markers.includes(row.type)).map(({ sessionId }) => sessionId))).toEqual(new Set(p.doomedIds))
    expect(heldBySessions(p.dbPath, "tool_content", p.doomedIds)).toBe(0)
    expect(heldBySessions(p.dbPath, "in_flight", p.doomedIds)).toBe(0)
    expect(sequences(p.dbPath)).toEqual(before.sequences)
    // The one more row is the content row.
    expect(result).toEqual({ sessionsErased: p.doomedIds.length, rowsErased: before.rows.length - after.length + 1 })
    expect(steps).toBeGreaterThan(p.doomedIds.length * 2)
    expect(await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))).toEqual({ sessionsErased: 0, rowsErased: 0 })
  })

  test("only a surviving parent needs its deleted child's historical result and usage", async () => {
    const p = await project()
    for (const { subagent } of [p.kept, p.doomed]) {
      const completion = buildSubagentCompleted({ childRunId: `${subagent}-run`, status: "completed", isError: false, content: "Done", totalTokens: 20, durationMs: 1 })
      const payload = Object.fromEntries(Object.entries(completion.payload).filter(([key]) => key !== "publications"))
      p.store.append({ ...completion, version: 5, payload, sessionId: subagent, aggregateId: `session:${subagent}`, timestamp: Date.now() })
    }
    await finalizeTestSessionDeletion(p.manager, p.kept.subagent)
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    query(p.dbPath, db => db.exec("update event set version = 3 where type = 'child_run.created'"))
    expect(migrateRunRecords(p.dbPath).repaired).toBe(1)
    expect(migrateCompletions(p.dbPath).repaired).toBe(1)
    const runs = createSubagentParentRuns(asAsyncEventReadSurface(p.store), p.kept.chat, false)
    await runs.replay()
    expect(runs.view.call(`${p.kept.subagent}-tool`)).toMatchObject({ result: "Done", totalTokens: 20 })
  })

  test("a subagent and a workflow deleted alone keep every row until their chat is deleted", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.subagent)
    await finalizeTestSessionDeletion(p.manager, p.doomed.workflow)
    const before = rows(p.dbPath)
    const counted = await readers(p.store, p.root, p.doomed.chat, p.fork)

    expect(planDeletedSessionErase(projectFolders(p.root))).toEqual([])
    for (const id of [p.doomed.subagent, p.doomed.nested, p.doomed.workflow, p.doomed.member]) {
      expect(() => eraseDeletedSessionsStep(p.dbPath, [id])).toThrow("not deleted with its owning chat")
    }
    expect(rows(p.dbPath)).toEqual(before)
    // The chat's totals add up the sessions of this tree, so it holds the deleted ones.
    expect(counted.subtree).toEqual(expect.arrayContaining([p.doomed.chat, p.doomed.subagent, p.doomed.nested]))

    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    expect(new Set(planDeletedSessionErase(projectFolders(p.root)))).toEqual(new Set(p.doomedIds))
  })

  test("an adopted subagent and an adopted workflow follow the chat that adopted them, not the one that launched them", async () => {
    const p = await project()
    const { chat, subagent, nested, workflow, member } = p.doomed
    const now = new Date(2).toISOString()
    p.store.appendBatch([
      buildSessionMetadataAppend(subagent, sessionAdoption(p.kept.chat, `${p.kept.chat}-conversation`, "adopt-subagent", now)),
      buildSessionMetadataAppend(p.kept.chat, buildSessionChildLinkedFact(subagent, now)),
      buildSessionMetadataAppend(chat, buildSessionChildUnlinkedFact(subagent, now)),
    ])
    p.store.appendBatch([
      { aggregateId: `workflow:${workflow}`, sessionId: workflow, timestamp: 2, ...workflowAdoption({ parentSessionId: p.kept.chat, conversationId: `${p.kept.chat}-conversation`, toolUseId: "adopt-workflow" }, now) },
      buildSessionMetadataAppend(member, sessionAdoption(p.kept.chat, `${p.kept.chat}-conversation`, "adopt-workflow", now)),
      buildSessionMetadataAppend(chat, buildSessionChildUnlinkedFact(member, now)),
      buildSessionMetadataAppend(p.kept.chat, buildSessionChildLinkedFact(member, now)),
    ])
    for (const id of [workflow, subagent, chat]) await finalizeTestSessionDeletion(p.manager, id)

    expect(planDeletedSessionErase(projectFolders(p.root))).toEqual([chat])
    for (const id of [subagent, nested, workflow, member]) {
      expect(() => eraseDeletedSessionsStep(p.dbPath, [id])).toThrow(`Session ${id} is not deleted with its owning chat`)
    }

    await finalizeTestSessionDeletion(p.manager, p.kept.chat)
    expect(new Set(planDeletedSessionErase(projectFolders(p.root)))).toEqual(new Set([...p.doomedIds, ...Object.values(p.kept)]))
  })

  test("a step refuses a living session that its caller names beside a deleted one, and changes nothing", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    const before = rows(p.dbPath)
    for (const living of [p.kept.chat, p.kept.subagent, p.kept.workflow, p.kept.member, p.fork]) {
      // Without a time budget, the step always goes on to the living session after it erases the deleted one.
      expect(() => eraseDeletedSessionsStep(p.dbPath, [p.doomed.chat, living], Number.POSITIVE_INFINITY)).toThrow(`Session ${living} is not deleted with its owning chat`)
    }
    expect(rows(p.dbPath)).toEqual(before)
  })

  test("a withdrawn erase stops before its next step with the newest rows gone, and a later one finishes from the store", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    const before = rows(p.dbPath)
    const withdrawal = new AbortController()
    let steps = 0
    await expect(eraseDeletedSessions(projectFolders(p.root), (ids) => {
      if (++steps === 3) withdrawal.abort(new Error("work started"))
      return eraseDeletedSessionsStep(p.dbPath, ids, 0)
    }, withdrawal.signal)).rejects.toThrow("work started")
    expect(steps).toBe(3)
    const left = rows(p.dbPath)
    const positions = new Set(left.map(({ position }) => position))
    const gone = before.filter(({ position }) => !positions.has(position))
    expect(gone).toHaveLength(3)
    expect(new Set(gone.map(({ sessionId }) => sessionId)).size).toBe(1)
    const rest = left.filter(({ sessionId, type }) => sessionId === gone[0]?.sessionId && type !== "session.deleted")
    expect(Math.max(...rest.map(({ position }) => position))).toBeLessThan(gone[0]?.position ?? 0)

    await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
    expect(planDeletedSessionErase(projectFolders(p.root))).toEqual([])
    expect(rows(p.dbPath).some((row) => row.type === "session.created" && p.doomedIds.includes(row.sessionId))).toBe(false)
  })

  test.each([
    ["a checkout of Flywheel's own source keeps deleted chats", true, JSON.stringify({ name: "flywheel-tui" })],
    ["a project whose package file does not parse keeps deleted chats", true, "<<<<<<< ours"],
    ["a project of another package erases deleted chats", false, JSON.stringify({ name: "other" })],
  ])("%s", async (_case, keeps, packageFile) => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    writeFileSync(join(p.root, "package.json"), packageFile)
    expect(planDeletedSessionErase(projectFolders(p.root)).length === 0).toBe(keeps)
  })

  test("the store's newest row stays until another write follows it, so the store's position never moves back", async () => {
    // A write that settles after the deletion follows the deletion marker.
    const root = makeTmpDir()
    const dbPath = resolveEventStoreDbFile(projectStateDir(root))
    const { deps, store } = makeDepsWithStore(root)
    const manager = createSessionManager(deps)
    await manager.createChat({ id: "old", name: "old" })
    await finalizeTestSessionDeletion(manager, "old")
    store.append({ aggregateId: "session:old", sessionId: "old", timestamp: 1, type: "session.duration.recorded", version: 1, actor: "flywheel", payload: { accumulatedActiveMs: 1 } })
    expect(rows(dbPath).at(-1)?.type).toBe("session.duration.recorded")

    expect(planDeletedSessionErase(projectFolders(root))).toEqual([])
    expect(eraseDeletedSessionsStep(dbPath, ["old"])).toBe(0)

    await manager.createChat({ id: "next", name: "next" })
    expect(planDeletedSessionErase(projectFolders(root))).toEqual(["old"])
    await eraseDeletedSessions(projectFolders(root), (ids) => eraseDeletedSessionsStep(dbPath, ids))
    expect(rows(dbPath).filter(({ sessionId }) => sessionId === "old").map(({ type }) => type)).toEqual(["session.deleted"])
  })

  describe("of text that sessions share", () => {
    const shared = section("shared")
    const named = (dbPath: string) => query(dbPath, sharedTextOf)
    const contentOf = (dbPath: string, sessionId: string) => query(dbPath, (db) => ({
      holds: db.query("select * from in_flight where session_id = ?").all(sessionId),
      nodes: db.query("select * from tool_content where session_id = ?").all(sessionId),
    }))
    const fixedTexts = (store: LocalSqliteEventStore, sessionId: string) => JSON.parse(store.readLatestPayloadByAggregateAndType(`session:${sessionId}`, "conversation.prompt.fixed") ?? "").parts.map(({ text }: { text: string }) => text)

    test("takes the session's names and the texts that no other session names, leaves the held content of a living chat alone, and the last erase takes the rest", async () => {
      const p = await project()
      const context = [{ kind: "user" as const, content: "independent fork" }]
      p.store.append(promptFixed(p.kept.chat, [shared, section(p.kept.chat)]))
      const prompt = promptFixed(p.doomed.chat, [shared, section("source")])
      p.store.append({ ...prompt, payload: { ...prompt.payload, opening: promptContextOpening(context) } })
      // The fork takes the prompt of its source, so it names the same texts.
      const fork = await p.manager.createChatFromContext(p.doomed.chat, context)
      p.store.stageSessionContentNodes(p.kept.chat, planSessionContent("staged and not named yet").nodes)
      const held = contentOf(p.dbPath, p.kept.chat)
      expect(held).toMatchObject({ holds: { length: 1 }, nodes: { length: 1 } })
      const before = named(p.dbPath)
      await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
      expect(named(p.dbPath)).toEqual(before)

      let steps = 0
      await eraseDeletedSessions(projectFolders(p.root), (ids) => {
        steps += 1
        const erased = eraseDeletedSessionsStep(p.dbPath, ids, 0)
        // A reader between two steps finds each text that a fact still names.
        p.store.read({})
        return erased
      })
      expect(steps).toBeGreaterThan(2)
      expect(named(p.dbPath)).toEqual({ ...before, names: before.names.filter(([id]) => id !== p.doomed.chat) })
      expect(contentOf(p.dbPath, p.kept.chat)).toEqual(held)
      expect(fixedTexts(p.store, fork)).toEqual([shared, section("source")])
      expect(fixedTexts(p.store, p.kept.chat)).toEqual([shared, section(p.kept.chat)])

      await finalizeTestSessionDeletion(p.manager, fork)
      await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
      expect(named(p.dbPath)).toEqual({ texts: [shared, section(p.kept.chat)], names: before.names.filter(([id]) => id === p.kept.chat), unnamed: 0 })

      await finalizeTestSessionDeletion(p.manager, p.kept.chat)
      p.store.append({ aggregateId: "project:papercuts", sessionId: "later", timestamp: 1, type: "test.later", version: 1, actor: "agent", payload: {} })
      await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
      expect(named(p.dbPath)).toEqual({ texts: [], names: [], unnamed: 0 })
    })

    test("takes the names of a session whose facts are all gone, which a cut run can leave", async () => {
      const p = await project()
      p.store.append(promptFixed(p.doomed.chat, [shared]))
      await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
      p.store.append({ aggregateId: "project:papercuts", sessionId: "later", timestamp: 1, type: "test.later", version: 1, actor: "agent", payload: {} })
      await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
      // A write that settled after the erase, and the run that took its one fact and no name.
      p.store.append(promptFixed(p.doomed.chat, [shared]))
      p.store.append({ aggregateId: "project:papercuts", sessionId: "later", timestamp: 1, type: "test.later", version: 1, actor: "agent", payload: {} })
      expect(eraseDeletedSessionsStep(p.dbPath, [p.doomed.chat], 0)).toBe(1)
      expect(p.store.read({ sessionId: p.doomed.chat, types: ["conversation.prompt.fixed"] })).toEqual([])
      expect(named(p.dbPath).names).toEqual([[p.doomed.chat, shared]])

      expect(planDeletedSessionErase(projectFolders(p.root))).toEqual([p.doomed.chat])
      await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
      expect(named(p.dbPath)).toEqual({ texts: [], names: [], unnamed: 0 })
    })

    test("does work that follows the names of the session, not the texts or names of the others", () => {
      /** The statement work of the release of `texts` names beside `others` sessions that name the same texts. */
      function workBeside(others: number, texts: number): number {
        using db = new Database(":memory:")
        const work = countStatementWork(db)
        const inserter = createSqliteEventInserter(db)
        const contents = Array.from({ length: texts }, (_, index) => section(`text ${index}`))
        for (const id of ["s", ...Array.from({ length: others }, (_, index) => `other-${index}`)]) inserter.insertEventRows([{ ...promptFixed(id, [...contents, section(`${id} own`)]), id }])
        const before = work.total
        while (releaseOneSharedText(db, "s"));
        const released = work.total - before
        expect(sharedTextOf(db)).toMatchObject({ unnamed: 0, texts: { length: others === 0 ? 0 : texts + others } })
        return released
      }
      const alone = workBeside(0, 3)
      expect(workBeside(0, 6) - alone).toBe(alone - workBeside(0, 0))
      expect(workBeside(300, 3)).toBe(alone)
    })
  })

  test("the plan's reads follow the deleted sessions, not the history of the living ones", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.doomed.chat)
    const planned = () => {
      using queries = spyOn(Database.prototype, "query")
      planDeletedSessionErase(projectFolders(p.root))
      return queries.mock.calls.map(([sql]) => String(sql))
    }
    const small = planned()
    for (let index = 0; index < 50; index++) appendUsage(p.store, p.kept.chat, 10, 5, 0.5)
    expect(planned()).toEqual(small)
    // Each read seeks an index. The one read without a key takes the store's newest row.
    const scans = query(p.dbPath, (db) => [...new Set(small)].filter((sql) =>
      db.query<{ detail: string }, []>(`explain query plan ${sql}`).all().some(({ detail }) => /^SCAN event\b/.test(detail))))
    expect(scans).toEqual([expect.stringContaining("order by position desc limit 1")])
  })
})
