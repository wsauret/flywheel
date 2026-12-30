import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { existsSync, mkdirSync } from "node:fs"
import * as artifacts from "../../../../../src/orchestration/session/persistence/storage/session-artifacts.js"
import { join } from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { listDebugLogFiles, resolveDebugLogDirectory, scanDebugLogFiles } from "../../../../../src/infra/diagnostics/debug-log.js"
import { asRecord } from "../../../../../src/infra/guards/record.js"
import { resolveConversationSearchDbFile, resolveEventStoreDbFile, resolveSessionSummaryDbFile, sessionRelativeDir } from "../../../../../src/infra/platform/files/paths.js"
import { acquireConversationSearchIndex, CONVERSATION_FTS_TABLE } from "../../../../../src/infra/substrate/store/conversation-fts.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { retiredFactVersions } from "../../../../../src/infra/substrate/store/fact-retention-registry.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { installedConversationDeletionFacts, workflowRunReader, workflowRunWriter } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { createSessionStatsReader } from "../../../../../src/orchestration/modules/subscription-usage/session-stats.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { deliverSessionInput } from "../../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { sessionParentage } from "../../../../../src/orchestration/session/metadata/catalog/session-parentage.js"
import { acquireSessionSummaryIndex } from "../../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import { eraseDeletedSessions, eraseDeletedSessionsStep, planDeletedSessionErase } from "../../../../../src/orchestration/session/persistence/storage/deleted-session-erase.js"
import { RETIRED_FORMAT_PASS_ID, deleteRetiredFormatChats } from "../../../../../src/orchestration/workspace-state/migrations/retired-format-chats.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { testDirectories, projectFolders } from "../../../../helpers/directories.js"
import { recoverProject } from "../../../../helpers/project-recovery.js"
import { usageFact } from "../../../../fixtures/session-summary-history.js"
import { cleanupTmpRoot, finalizeTestSessionDeletion, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../../session/_session-manager-fixtures.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

afterEach(cleanupTmpRoot)

interface Row { readonly position: number; readonly sessionId: string; readonly type: string }

/** A chat with a subagent, that subagent's own subagent, and a started workflow. */
interface Family { readonly chat: string; readonly subagent: string; readonly nested: string; readonly workflow: string; readonly member: string }

/** An opened project with the chat families `old` and `kept` and an independent fork of `old`, all in current versions. */
async function project() {
  const root = makeTmpDir()
  const directories = testDirectories(root)
  prepareWorkspaceState(directories).generation.release()
  const dbPath = resolveEventStoreDbFile(projectStateDir(root))
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const family = async (chat: string): Promise<Family> => {
    await manager.createChat({ id: chat, conversationId: `${chat}-conversation`, name: chat })
    const subagent = await publishTestSubagent(manager, root, `${chat}-subagent`, chat)
    const nested = await publishTestSubagent(manager, root, `${chat}-nested`, subagent)
    const workflow = await publishTestWorkflow(manager, { id: `${chat}-workflow`, launchedFrom: { parentSessionId: chat, conversationId: `${chat}-conversation`, toolUseId: `${chat}-launch` } })
    const member = await startTestWorkflowMember(manager, store, workflow)
    return { chat, subagent, nested, workflow, member }
  }
  const old = await family("old")
  const kept = await family("kept")
  const tree = await tryOpenConversationTree({ conversationId: `${old.chat}-conversation`, sessionId: old.chat, store: deps.projectionReader, writer: asAsyncEventWriter(store) })
  await tree?.appendMessages([{ kind: "user", content: "independent fork" }])
  tree?.dispose()
  const fork = await manager.forkChat(old.chat)
  return {
    root, directories, dbPath, store, manager, old, kept, fork,
    open: () => { prepareWorkspaceState(directories).generation.release() },
  }
}

function query<T>(dbPath: string, run: (db: Database) => T): T {
  const db = new Database(dbPath)
  try { return run(db) } finally { db.close() }
}

/** Versions that no reader decodes. Their chats are deleted at open, and their rows stay until the idle erase. */
const UNREAD_VERSIONS: readonly (readonly [type: string, versions: readonly number[]])[] = [
  ["model.usage.measured", [3, 4, 5]], ["prompt.assembled", [2, 3, 4]], ["tool_surface.selected", [2, 3, 4]], ["model.requested", [1, 2, 3, 4, 5]],
  ["model.request.dispatched", [1]], ["model.response_received", [1, 2]], ["model.usage.recorded", [1, 2, 3, 4]], ["model.stream.summary.recorded", [1, 2]],
  ["file.changed", [1, 2, 3]], ["session.roles.snapshotted", [2, 3]], ["session.roles.updated", [2, 3]], ["session.representation.retired", [1]],
]

/** Appends a row of `type` in `version` to a session, with a payload that no reader of any build decodes. */
function appendRow(store: ReturnType<typeof createSqliteEventStore>, sessionId: string, type: string, version: number): void {
  store.append({ aggregateId: `session:${sessionId}`, sessionId, type, version, timestamp: 1, actor: "provider", payload: {} })
}

/** Appends a tool result as releases through v0.1.7 recorded it after an interruption. */
function appendEarlierResult(store: ReturnType<typeof createSqliteEventStore>, sessionId: string): void {
  store.append({ aggregateId: `session:${sessionId}`, sessionId, type: "tool.result.recorded", version: 1, timestamp: 1, actor: "flywheel", payload: { toolUseId: "call", outcome: "interrupted" } })
}

const resultVersions = (dbPath: string) => Object.fromEntries(query(dbPath, (db) => db.query<{ id: string; version: number }, []>(
  "select session_id as id, version from event where type = 'tool.result.recorded'",
).all().map(({ id, version }) => [id, version])))

function appendCurrentUsage(store: ReturnType<typeof createSqliteEventStore>, sessionId: string, sequence: number): void {
  const { position: _position, id: _id, seq: _seq, ...fact } = usageFact(1, sessionId, `request-${sequence}`)
  store.append(fact)
}

/** Every record the project's log holds at warning level or above, or with `message`. */
function logged(root: string, message?: string) {
  return [...scanDebugLogFiles(listDebugLogFiles(resolveDebugLogDirectory({ stateDir: projectStateDir(root) })))].flatMap((record) => {
    const payload = asRecord(record.payload)
    return (message === undefined ? record.type === "log.warn" || record.type === "log.error" : payload?.message === message) ? [payload] : []
  })
}

/** Gives a stored creation a retired version and drops everything but its kind and parents, so no reader decodes it. */
function retireCreation(dbPath: string, ids: readonly string[], version = 4): void {
  query(dbPath, (db) => db.query(`
    update event set version = $version, payload = json_object(
      'kind', json_extract(payload, '$.kind'), 'launchedFrom', json_extract(payload, '$.launchedFrom'), 'workflowMembership', json_extract(payload, '$.workflowMembership'))
    where type = 'session.created' and session_id in (select value from json_each($ids))
  `).run({ $version: version, $ids: JSON.stringify(ids) }))
}

const marks = (dbPath: string): readonly string[] => query(dbPath, (db) => db.query<{ id: string }, []>(
  "select session_id as id from event where type in ('session.deleted', 'workflow.run.deleted') order by position",
).all().map(({ id }) => id))
const rows = (dbPath: string): readonly Row[] => query(dbPath, (db) => db.query<Row, []>("select position, session_id as sessionId, type from event order by position").all())
const chatFolder = (root: string, id: string): string => join(projectStateDir(root), sessionRelativeDir(id))

describe("deleting chats in a retired format at open", () => {
  test("one listed row deep in a chat deletes its whole tree, leaves first, with its files, and nothing else", async () => {
    const p = await project()
    appendRow(p.store, p.old.nested, "model.usage.measured", 5)
    appendEarlierResult(p.store, p.old.nested)
    appendEarlierResult(p.store, p.kept.nested)
    p.store.putInFlight(p.old.nested, "held", "cell", {})
    for (const id of [p.old.chat, p.old.nested, p.kept.chat]) mkdirSync(chatFolder(p.root, id), { recursive: true })
    await Log.init({ stateDir: projectStateDir(p.root) })
    try { p.open() } finally { await Log.closeGlobal() }

    const marked = marks(p.dbPath)
    expect(new Set(marked)).toEqual(new Set(Object.values(p.old)))
    expect(marked).toHaveLength(5)
    expect(marked.at(-1)).toBe(p.old.chat)
    expect(marked.indexOf(p.old.nested)).toBeLessThan(marked.indexOf(p.old.subagent))
    expect(marked.indexOf(p.old.member)).toBeLessThan(marked.indexOf(p.old.workflow))
    expect([p.old.chat, p.old.nested, p.kept.chat].map((id) => existsSync(chatFolder(p.root, id)))).toEqual([false, false, true])
    expect(p.store.readInFlight(p.old.nested, "held")).toEqual([])
    // The deletion comes before the conversions, which pass over the rows of a chat that it took.
    expect(resultVersions(p.dbPath)).toEqual({ [p.old.nested]: 1, [p.kept.nested]: 3 })
    expect(logged(p.root, "chats in a retired format deleted")).toEqual([
      expect.objectContaining({ trees: 1, chats: 1, workflows: 1, agents: 3, refused: 0, versions: ["model.usage.measured@5"] }),
    ])
    const catalog = await createSessionManager(makeDepsWithStore(p.root).deps).listMetadata()
    expect(catalog.errors).toEqual([])
    expect(catalog.sessions.map(({ id }) => id).sort()).toEqual([p.kept.chat, p.kept.subagent, p.kept.nested, p.kept.member, p.fork].sort())

    const after = rows(p.dbPath)
    p.open()
    expect(rows(p.dbPath)).toEqual(after)
  })

  test("damage, an unknown type, and a version above the list select nothing, and a creation that does not read stays an error", async () => {
    const p = await project()
    for (const payload of ["{", "[]", "null", "false", "1", '"text"']) {
      appendRow(p.store, p.old.chat, "model.usage.measured", 5)
      query(p.dbPath, (db) => db.query("update event set payload = ? where position = (select max(position) from event)").run(payload))
    }
    query(p.dbPath, (db) => db.query("update event set version = 4, payload = '{' where type = 'session.created' and session_id = $id").run({ $id: p.old.nested }))
    // Without its kind, a creation in a listed version names no tree to delete.
    query(p.dbPath, (db) => db.query("update event set version = 4, payload = '{}' where type = 'session.created' and session_id = $id").run({ $id: p.fork }))
    for (const [type, versions] of retiredFactVersions()) appendRow(p.store, p.old.subagent, type, Math.max(...versions) + 94)
    appendRow(p.store, p.old.member, "never.known", 1)

    p.open()

    expect(marks(p.dbPath)).toEqual([])
    const { errors } = await createSessionManager(makeDepsWithStore(p.root).deps).listMetadata()
    expect(errors.map(({ sessionId }) => sessionId).sort()).toEqual([p.old.nested, p.old.subagent, p.fork].sort())
  })

  test("a leftover goes once its chat is deleted or gone, and one whose owner does not read stays", async () => {
    const p = await project()
    const occupiedChild = await publishTestSubagent(p.manager, p.root, "occupied-child", p.fork)
    // An earlier release deleted the chat alone. Nothing of the tree's root is left at all.
    query(p.dbPath, (db) => {
      db.query("delete from event where session_id = $id").run({ $id: p.old.chat })
      db.query("delete from event where session_id = ? and type = 'session.created'").run(p.fork)
      db.query("update event set payload = '{' where type = 'session.created' and session_id = $id").run({ $id: p.kept.subagent })
    })
    await finalizeTestSessionDeletion(p.manager, p.old.subagent)
    retireCreation(p.dbPath, [p.old.nested, p.old.member, p.kept.nested, occupiedChild])

    p.open()

    const leftovers = [p.old.nested, p.old.subagent, p.old.member, p.old.workflow]
    expect(marks(p.dbPath)).toEqual([...leftovers, p.old.chat])
    // The earlier subagent deletion wrote an unlink even under the absent root.
    expect(planDeletedSessionErase(projectFolders(p.root)).toSorted()).toEqual([...leftovers, p.old.chat].sort())
    await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
    expect(rows(p.dbPath).filter(({ sessionId, type }) => leftovers.includes(sessionId) && !type.endsWith(".deleted"))).toEqual([])
  })

  test("an already deleted listed child settles its absent parent even when only the unlink remains", async () => {
    const p = await project()
    const child = await publishTestSubagent(p.manager, p.root, "orphan", p.fork)
    query(p.dbPath, (db) => db.query("delete from event where session_id = ?").run(p.fork))
    await finalizeTestSessionDeletion(p.manager, child)
    retireCreation(p.dbPath, [child])
    expect(rows(p.dbPath).filter(({ sessionId }) => sessionId === p.fork).map(({ type }) => type)).toEqual(["session.child.unlinked"])
    p.store.close()
    p.open()
    p.open()
    expect(marks(p.dbPath)).toEqual([child, p.fork])
    expect((await createSessionManager(makeDepsWithStore(p.root).deps).listMetadata()).errors).toEqual([])
    await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
    expect(rows(p.dbPath).filter(({ sessionId }) => sessionId === child || sessionId === p.fork).map(({ type }) => type)).toEqual(["session.deleted", "session.deleted"])
  })

  test("a recipient returns unread peer input once, even after a retry", async () => {
    const p = await project()
    const delivery = { manager: p.manager, projectionReader: asAsyncEventReadSurface(p.store), eventWriter: asAsyncEventWriter(p.store) }
    for (const toolUseId of ["first", "second"]) {
      const producer = { kind: "session" as const, sessionId: p.kept.chat, conversationId: "kept-conversation", toolUseId, hop: 0, envelope: { name: "kept", relation: "other" as const, waits: false } }
      expect(await deliverSessionInput(delivery, p.old.chat, { text: toolUseId, producer })).toMatchObject({ status: "held" })
    }
    appendRow(p.store, p.old.chat, "model.usage.measured", 5)
    const notices = () => p.store.readInFlight(p.kept.chat, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    using _failure = spyOn(artifacts, "deleteWorkflowArtifacts").mockImplementationOnce(() => { throw new Error("busy") })
    p.open()
    expect(notices()).toEqual([])
    p.open()
    const returned = notices()
    expect(returned).toHaveLength(1)
    expect(returned[0]?.payload).toMatchObject({ conversationId: "kept-conversation", text: expect.stringMatching(/reason="deleted".*first.*second/s) })
    p.open()
    expect(notices()).toEqual(returned)
  })

  test("a deleted chat in a retired format selects nothing that lives", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.old.chat)
    retireCreation(p.dbPath, Object.values(p.old))
    const before = marks(p.dbPath)
    p.open()
    expect(marks(p.dbPath)).toEqual(before)
  })

  test("a live peer leaves the deletion to the next open that owns the store alone", async () => {
    const p = await project()
    appendRow(p.store, p.old.chat, "model.usage.measured", 5)
    const peer = prepareWorkspaceState(p.directories)
    // The peer's own open ran the pass; what another process stored since is new.
    expect(marks(p.dbPath)).toHaveLength(5)
    appendRow(p.store, p.kept.chat, "model.usage.measured", 5)
    appendEarlierResult(p.store, p.fork)
    p.open()
    expect(marks(p.dbPath)).toHaveLength(5)
    // A conversion checks each row again under the write lock, so it runs beside the peer.
    expect(resultVersions(p.dbPath)).toEqual({ [p.fork]: 3 })
    peer.generation.release()
    p.open()
    expect(marks(p.dbPath)).toHaveLength(10)
  })

  test("a tree whose files cannot be removed keeps its rows, stops no open, shows its error, and goes at a later one", async () => {
    const p = await project()
    await finalizeTestSessionDeletion(p.manager, p.kept.chat)
    const deleted = marks(p.dbPath)
    retireCreation(p.dbPath, [p.old.chat, ...Object.values(p.kept)])
    using _failure = spyOn(artifacts, "deleteWorkflowArtifacts").mockImplementationOnce(() => { throw new Error("busy") })
    p.open()
    expect(marks(p.dbPath)).toEqual(deleted)
    const errors = async () => (await createSessionManager(makeDepsWithStore(p.root).deps).listMetadata()).errors.map(({ sessionId }) => sessionId)
    await Log.init({ stateDir: projectStateDir(p.root) })
    try { expect(await errors()).toEqual([p.old.chat]) } finally { await Log.closeGlobal() }
    // The recovery read of the chat passes over its later rows and those of the deleted chat.
    expect(logged(p.root)).toEqual([])

    p.open()
    expect(marks(p.dbPath)).toHaveLength(deleted.length + 5)
    expect(await errors()).toEqual([])
  })

  test("an open reads the listed families above its watermark and no history of the project", async () => {
    const p = await project()
    p.open()
    const checked = query(p.dbPath, (db) => db.query<{ position: number }, { $id: string }>(
      "select position from event where type = 'workspace.facts.checked' and json_extract(payload, '$.migrationId') = $id").get({ $id: RETIRED_FORMAT_PASS_ID })?.position ?? 0)
    expect(checked).toBeGreaterThan(0)
    const pass = (added: number) => {
      for (let index = 0; index < added; index++) appendCurrentUsage(p.store, p.kept.chat, index)
      using queries = spyOn(Database.prototype, "query")
      deleteRetiredFormatChats(p.dbPath, p.directories.stateDir)
      return queries.mock.calls.map(([sql]) => String(sql)).filter((sql) => /^\s*select\b.*\bindexed by event_type_idx\b/s.test(sql))
    }
    const one = pass(1)
    expect(pass(200)).toEqual(one)
    expect(one.filter((sql) => sql.includes("aggregate_id as aggregateId"))).toEqual([])
    const listed = one.filter((sql) => sql.includes("json_valid(payload)"))
    expect(listed).toHaveLength(retiredFactVersions().length)
    const plan = query(p.dbPath, (db) => db.query<{ detail: string }, []>(`explain query plan ${listed[0]}`).all().map(({ detail }) => detail))
    expect(plan[0]).toBe("SEARCH event USING INDEX event_type_idx (type=? AND position>?)")
    // Nothing stored since: not even the listed families are read.
    expect(pass(0).filter((sql) => sql.includes("json_valid(payload)"))).toEqual([])
  })

  test("one listed suffix reads only the selected tree regardless of unrelated history", async () => {
    const p = await project()
    const measure = (family: Family) => {
      p.open()
      appendRow(p.store, family.nested, "model.usage.measured", 5)
      let visits = 0
      const prepare = Database.prototype.query
      const counted = new WeakSet<object>()
      using _reads = spyOn(Database.prototype, "query").mockImplementation(function<Result, Params extends SQLQueryBindings | SQLQueryBindings[]>(this: Database, sql: string) {
        const statement = (prepare<Result, Params>).call(this, sql)
        if (counted.has(statement) || !/^\s*select\b/i.test(sql)) return statement
        counted.add(statement)
        const iterate = statement.iterate.bind(statement)
        const all = statement.all.bind(statement)
        const get = statement.get.bind(statement)
        statement.iterate = function* (...args) {
          for (const row of iterate(...args)) {
            visits++
            yield row
          }
        }
        statement.all = (...args) => {
          const result = all(...args)
          visits += result.length
          return result
        }
        statement.get = (...args) => {
          const row = get(...args)
          if (row) visits++
          return row
        }
        return statement
      })
      deleteRetiredFormatChats(p.dbPath, projectStateDir(p.root))
      expect(visits).toBeGreaterThan(0)
      return visits
    }
    const small = measure(p.old)
    for (let n = 0; n < 200; n++) {
      const sessionId = `other-${n}`
      p.store.append({ sessionId, aggregateId: `session:${sessionId}`, timestamp: 1, actor: "flywheel", type: "session.created", version: 6, payload: { kind: "chat" } })
      appendRow(p.store, sessionId, "session.deleted", 1)
    }
    expect(measure(p.kept)).toBe(small)
    expect(marks(p.dbPath)).toHaveLength(210)
  })

  test("a rewritten owner and an adoption both move a child out of the selected tree", async () => {
    const p = await project()
    query(p.dbPath, (db) => db.exec("drop index event_session_type_position_idx"))
    p.open()
    query(p.dbPath, (db) => db.query("update event set payload = json_set(payload, '$.launchedFrom.parentSessionId', ?) where type = 'session.created' and session_id = ?").run(p.kept.chat, p.old.nested))
    p.store.append({ sessionId: p.old.workflow, aggregateId: `workflow:${p.old.workflow}`, type: "workflow.run.adopted", version: 1, actor: "flywheel", timestamp: 1, payload: { launchedFrom: { parentSessionId: p.kept.chat } } })
    appendRow(p.store, p.old.chat, "model.usage.measured", 5)
    deleteRetiredFormatChats(p.dbPath, projectStateDir(p.root))
    expect(marks(p.dbPath)).toEqual([p.old.subagent, p.old.chat])
  })

  test("every reader of the project answers past the unreadable rows of a deleted chat, and the erase takes them", async () => {
    const p = await project()
    const runs = workflowRunWriter(asAsyncEventReadSurface(p.store), p.manager.commitWorkflow)
    await runs.update(p.old.workflow, (run) => ({ ...run, label: "Renamed" }))
    appendCurrentUsage(p.store, p.kept.nested, 0)
    appendCurrentUsage(p.store, p.old.nested, 1)
    for (const [type, versions] of UNREAD_VERSIONS) for (const version of versions) appendRow(p.store, p.old.member, type, version)
    p.store.append({ aggregateId: `session:${p.old.subagent}`, sessionId: p.old.subagent, timestamp: 1, type: "session.label.updated", version: 1, actor: "flywheel", payload: { label: "later" } })
    // Before v0.1.0 a workflow was a session.
    const converted = "old-workflow-session"
    p.store.append({ aggregateId: `session:${converted}`, sessionId: converted, timestamp: 1, type: "session.created", version: 3, actor: "flywheel", payload: { kind: "workflow", launchedFrom: { parentSessionId: p.old.chat } } })
    const old = [...Object.values(p.old), converted]
    for (const [version, id] of [p.old.subagent, p.old.nested, converted, p.old.chat, p.old.member].entries()) retireCreation(p.dbPath, [id], version + 1)
    query(p.dbPath, (db) => {
      const ids = JSON.stringify(old)
      db.query("update event set payload = json_object('launchedFrom', json_extract(payload, '$.launchedFrom')) where type = 'workflow.run.registered' and session_id = $id").run({ $id: p.old.workflow })
      db.query("update event set version = 99 where type like 'child_run.%' and session_id in (select value from json_each($ids))").run({ $ids: ids })
      db.query("update event set payload = '{' where type = 'chat.entries.appended' and session_id in (select value from json_each($ids))").run({ $ids: ids })
    })
    p.store.close()
    await Log.init({ stateDir: projectStateDir(p.root) })
    await using _log = { [Symbol.asyncDispose]: () => Log.closeGlobal() }
    p.open()
    expect(new Set(marks(p.dbPath))).toEqual(new Set(old))
    expect(logged(p.root, "chats in a retired format deleted")).toEqual([
      expect.objectContaining({ trees: 1, versions: expect.arrayContaining([1, 2, 3, 4, 5].map((version) => `session.created@${version}`)) }),
    ])

    const { deps, store } = makeDepsWithStore(p.root)
    const reader = { ...asAsyncEventReadSurface(store) }
    const manager = createSessionManager({ ...deps, projectionReader: reader })
    const catalog = await manager.listMetadata()
    expect(catalog.errors).toEqual([])
    expect(catalog.sessions.map(({ id }) => id).sort()).toEqual([p.kept.chat, p.kept.subagent, p.kept.nested, p.kept.member, p.fork].sort())
    expect((await manager.listActive()).errors).toEqual([])
    expect((await workflowRunReader(reader).list()).map(({ workflowId }) => workflowId)).toEqual([p.kept.workflow])
    expect(await workflowRunReader(reader).read(p.old.workflow)).toBeNull()
    expect(await sessionParentage(reader).descendants([p.old.chat, p.kept.chat])).toEqual(new Set([p.old.chat, p.kept.chat, p.kept.subagent, p.kept.nested, p.kept.member]))

    const summary = acquireSessionSummaryIndex(resolveSessionSummaryDbFile(projectStateDir(p.root)), reader, { shared: false })
    try {
      const totals = (await summary.waitForTotals([p.kept.chat], "rebuilt")).summaries.get(p.kept.chat)
      expect(totals?.errors).toEqual({})
      expect(totals?.budget?.totalCost).toBe(2)
      expect(query(resolveSessionSummaryDbFile(projectStateDir(p.root)), (db) => db.query("select session_id from session_summary_usage").all())).toEqual([{ session_id: p.kept.nested }])
      expect(await createSessionStatsReader(() => summary)(p.kept.chat)).toMatchObject({ totals: { attempts: 1, estimatedBilledUsd: 2 } })
    } finally { await summary.dispose() }
    const search = acquireConversationSearchIndex(resolveConversationSearchDbFile(projectStateDir(p.root)), reader, installedConversationDeletionFacts())
    try {
      const index = await search.through(store.currentPosition())
      expect(index.query(`select conversation_id from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match 'independent'`).all()).toHaveLength(1)
    } finally { await search.dispose() }
    const recovery = await recoverProject({ directories: p.directories, reader, writer: asAsyncEventWriter(store) })
    expect(recovery.degraded).toEqual([])
    await Log.closeGlobal()
    expect(logged(p.root)).toEqual([])

    expect(new Set(planDeletedSessionErase(projectFolders(p.root)))).toEqual(new Set(old))
    await eraseDeletedSessions(projectFolders(p.root), (ids) => eraseDeletedSessionsStep(p.dbPath, ids))
    expect(new Set(rows(p.dbPath).filter(({ sessionId }) => old.includes(sessionId)).map(({ type }) => type))).toEqual(new Set(["session.deleted", "workflow.run.deleted"]))
  })
})
