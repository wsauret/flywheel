import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter, StateRequestNotServedError, type EventStoreReadSurface, type FactQuery } from "../../../../../src/infra/substrate/store/event-store-types"
import { Log } from "../../../../../src/infra/diagnostics/log"
import { listDebugLogFiles, resolveDebugLogDirectory, scanDebugLogFiles, type DebugLogRecord } from "../../../../../src/infra/diagnostics/debug-log"
import { searchEvents } from "../../../../../src/infra/substrate/store/search/event-search"
import { installedChildSessionHistory } from "../../../../../src/orchestration/session/control/module-session-operations"
import { asRecord, type UnknownRecord } from "../../../../../src/infra/guards/record"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { openProjectState, recoverProject, type ProjectStateInput } from "../../../../helpers/project-recovery"
import { buildDurableSubagentCreated, buildSubagentPrompted, buildSubagentResumed } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { loadSubagentRunsFromEvents, SUBAGENT_RUN_FACT_TYPES } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-projection"
import { createSessionManager } from "../../../../../src/orchestration/session/manager"
import { removeOwnerPid } from "../../../../../src/orchestration/session/pid-lock"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer"
import { testDirectories, projectFolders } from "../../../../helpers/directories"
import { POSIX_FAILURE_STAGING } from "../../../../helpers/posix-failure-staging"
import { countStateRequests } from "../../../../helpers/state-requests"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const roots: string[] = []
afterEach(async () => {
  await Log.closeGlobal()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function publishRunningChild({ unreadableRun = false, logged = false } = {}) {
  const projectRoot = mkdtempSync(join(tmpdir(), "subagent-child-recovery-"))
  roots.push(projectRoot)
  if (logged) await Log.init({ stateDir: projectStateDir(projectRoot) })
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  if (unreadableRun) {
    // The sweep must reach the healthy child after it encounters a newer run shape.
    store.append({ aggregateId: "session:unreadable", sessionId: "unreadable", timestamp: Date.now(), type: "child_run.created", version: 99, actor: "flywheel", payload: {} })
  }
  const writer = asAsyncEventWriter(store)
  const localReader: EventStoreReadSurface = {
    ...store,
    read(query: FactQuery = {}) {
      if (!query.aggregateId && !query.sessionId && query.types?.includes("session.auth.profile.selected")) {
        throw new Error("orphan recovery must not fold the full session metadata family")
      }
      return store.read(query)
    },
    readTolerant(query: FactQuery = {}) {
      if (!query.aggregateId && !query.sessionId && query.types?.includes("session.auth.profile.selected")) {
        throw new Error("orphan recovery must not fold the full session metadata family")
      }
      return store.readTolerant(query)
    },
  }
  const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, projectionReader: asAsyncEventReadSurface(localReader), writer })
  const reader = asAsyncEventReadSurface(localReader)
  await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "parent", initialState: "inactive" })
  const created = buildDurableSubagentCreated({
    childSessionId: "child",
    childRunId: "run",
    conversationId: "child-conversation",
    parentSessionId: "parent",
    parentConversationId: "parent-conversation",
    parentToolCallId: "parent-tool",
    persona: { name: "explorer", kind: "persona" },
    capabilityGrant: {
      operation: "subagent",
      required: [],
      capabilities: [],
      moduleIds: [],
      requireWorkflowConfirmation: false,
      workflowsMode: "off",
      identity: "test",
    },
    admittedModuleIds: [],
    skillsRevision: 7,
    model: "test/model",
    tools: ["read"],
    executionCwd: projectRoot,
    budget: { maxTurns: 10, maxTokens: 1000 },
    parentDepth: 0,
    description: "child",
  })
  await manager.publishSubagent({
    id: "child",
    conversationId: "child-conversation",
    description: "child",
    launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "parent-tool" },
    initialRoles: {},
    runBinding: prepareSessionFactAppend("child", created),
    assignment: "inspect",
    promptFact: prepareSessionFactAppend("child", buildSubagentPrompted({
      childRunId: "run",
      prompt: "inspect",
      task: "durable task",
      toolNames: ["read"],
    })),
  })
  expect(loadSubagentRunsFromEvents(store.read({
    aggregateId: "session:child",
    types: SUBAGENT_RUN_FACT_TYPES,
  }))).toEqual([
    expect.objectContaining({
      childRunId: "run",
      status: "created",
      prompt: "inspect",
      task: "durable task",
      promptToolNames: ["read"],
    }),
  ])
  return { projectRoot, store, reader, writer, manager }
}

/** Text a decoder failure's message carries, which no diagnostic may hold. */
const PAYLOAD_MARKER = "payload-marker-7f3a"

/** A child run row this build cannot decode: an unknown version, or a
 *  malformed body of a known one. */
function appendUnreadableRun(store: ReturnType<typeof createSqliteEventStore>, sessionId: string, version = 99) {
  store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now(), type: "child_run.created", version, actor: "flywheel", payload: {} })
}

const SUMMARY_MESSAGE = "recover orphaned child run failed"

function logRecords(projectRoot: string): DebugLogRecord[] {
  return [...scanDebugLogFiles(listDebugLogFiles(resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) })))]
}

/** The `log.<level>` records of `message` in the project's log, with their payloads. */
function summaries(projectRoot: string, message = SUMMARY_MESSAGE): (DebugLogRecord & { payload: UnknownRecord })[] {
  return logRecords(projectRoot).flatMap((record) => {
    const payload = asRecord(record.payload)
    return payload?.message === message ? [{ ...record, payload }] : []
  })
}

/** Every byte the project's log directory holds. */
function logText(projectRoot: string): string {
  const dir = resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) })
  return readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("")
}

/** The state Worker's deferred orphan scan over a new composition. Returns how many child runs it settled. */
async function recoverOrphans(input: ProjectStateInput): Promise<number> {
  const result = await openProjectState(input).sessions.request({ kind: "session.recover-orphaned-runs" })
  if (result.kind !== "session.recover-orphaned-runs.result") throw new Error(`unexpected session result: ${result.kind}`)
  return result.value
}

describe("durable subagent child recovery", () => {
  test("reconstructs the same run as crash-paused without executing it", async () => {
    const { projectRoot, store, reader, writer, manager } = await publishRunningChild()
    removeOwnerPid("child", projectStateDir(projectRoot))

    await recoverProject({ directories: testDirectories(projectRoot), reader, writer })

    const run = loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)
    expect(run).toMatchObject({
      childRunId: "run",
      status: "interrupted",
      interruptionReason: "runtime_restarted",
      skillsRevision: 7,
      maxTurns: 10,
      maxTokens: 1000,
      promptToolNames: ["read"],
    })
    expect(await manager.read("child")).toMatchObject({ lifecycleState: "inactive" })
    store.close()
  })

  test("settles an inactive child once per attempt even beside unreadable run history", async () => {
    const { projectRoot, store, reader, writer, manager } = await publishRunningChild({ unreadableRun: true })
    removeOwnerPid("child", projectStateDir(projectRoot))
    // An earlier build deactivated the child without settling its run.
    await manager.updateLifecycleState("child", "inactive")
    await recoverProject({ directories: testDirectories(projectRoot), reader, writer })
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)).toMatchObject({ status: "created" })

    expect(await recoverOrphans({ directories: testDirectories(projectRoot), reader, writer })).toBe(1)
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)).toMatchObject({
      childRunId: "run", status: "interrupted", interruptionReason: "runtime_restarted",
    })
    const counter = countStateRequests(reader)
    expect(await recoverOrphans({ directories: testDirectories(projectRoot), reader: counter.reader, writer })).toBe(0)
    expect(counter.take().filter(({ query }) => query?.types?.includes("child_run.created")).flatMap(({ query }) => query?.aggregateIds ?? [])).toEqual(["session:unreadable"])
    await writer.append(prepareSessionFactAppend("child", buildSubagentResumed({
      childRunId: "run",
      authorizationId: "explicit:parent-tool",
      continuation: 1,
    })))
    expect(await recoverOrphans({ directories: testDirectories(projectRoot), reader, writer })).toBe(1)
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)).toMatchObject({
      childRunId: "run", status: "interrupted", interruptionReason: "runtime_restarted", continuationCount: 1,
    })
    store.close()
  })

  test("never reads the run history of a deleted session", async () => {
    const { projectRoot, store, reader, writer } = await publishRunningChild({ unreadableRun: true })
    store.append({ aggregateId: "session:unreadable", sessionId: "unreadable", timestamp: Date.now(), type: "session.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: new Date().toISOString() } })
    const counter = countStateRequests(reader)
    await recoverOrphans({ directories: testDirectories(projectRoot), reader: counter.reader, writer })
    expect(counter.take().filter(({ query }) => query?.types?.includes("child_run.created")).flatMap(({ query }) => query?.aggregateIds ?? [])).toEqual(["session:child"])
    store.close()
  })

  test("leaves an open run alone while its owner is alive, and settles it after the pass pauses its session", async () => {
    const { projectRoot, store, reader, writer, manager } = await publishRunningChild()
    expect(await recoverOrphans({ directories: testDirectories(projectRoot), reader, writer })).toBe(0)
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)).toMatchObject({ status: "created" })
    removeOwnerPid("child", projectStateDir(projectRoot))
    expect(await manager.read("child")).toMatchObject({ lifecycleState: "active" })
    // An active session's run is never settled while the session is active:
    // the pass pauses the session first, then settles its run.
    expect((await recoverProject({ directories: testDirectories(projectRoot), reader, writer })).sessionIds).toEqual(["child"])
    expect(await manager.read("child")).toMatchObject({ lifecycleState: "inactive" })
    expect(loadSubagentRunsFromEvents(store.read({ aggregateId: "session:child", types: SUBAGENT_RUN_FACT_TYPES })).at(-1)).toMatchObject({ status: "interrupted" })
    store.close()
  })

  test("summarizes unreadable run history once across scans and restarts, without its content", async () => {
    const { projectRoot, store, reader, writer, manager } = await publishRunningChild({ unreadableRun: true, logged: true })
    appendUnreadableRun(store, "unreadable-b", 4)
    appendUnreadableRun(store, "unreadable-b", 4)
    removeOwnerPid("child", projectStateDir(projectRoot))
    await manager.updateLifecycleState("child", "inactive")
    const ports = { directories: testDirectories(projectRoot), reader, writer }

    expect(await recoverOrphans(ports)).toBe(1)
    const [first, ...others] = summaries(projectRoot)
    expect(others).toEqual([])
    expect(first).toMatchObject({
      type: "log.error",
      sessionId: "unreadable",
      payload: {
        repeatScans: 0,
        failedSessions: 2,
        failures: [{
          kind: "schema-mismatch",
          type: "child_run.created",
          sessions: 2,
          omittedSessions: 0,
          examples: [{ sessionId: "unreadable", version: 99, sessions: 1 }, { sessionId: "unreadable-b", version: 4, sessions: 1 }],
        }],
      },
    })

    expect(await recoverOrphans(ports)).toBe(0)
    const repeated = summaries(projectRoot)
    expect(repeated).toHaveLength(1)
    expect(repeated[0]?.payload).toMatchObject({ digest: first?.payload.digest, firstSeen: first?.payload.firstSeen, repeatScans: 1 })

    const text = logText(projectRoot)
    for (const content of [PAYLOAD_MARKER, "errorDetail", "stack", "version 99 ("]) expect(text).not.toContain(content)
    const searched = searchEvents({ stateDir: projectStateDir(projectRoot), errorsOnly: true, limit: 0 }).matches
    expect(searched.filter((row) => row.source === "log" && asRecord(row.record.payload)?.message === SUMMARY_MESSAGE)).toHaveLength(1)
    expect(searchEvents({ stateDir: projectStateDir(projectRoot), pattern: "unreadable-b", limit: 0 }).matches.some((row) => row.source === "log" && row.record.type === "log.error")).toBe(true)
    store.close()
  })

  test("keeps a changed condition as history, closes it once when it clears, and counts a recurrence afresh", async () => {
    const { projectRoot, store, reader, writer } = await publishRunningChild({ logged: true })
    for (const sessionId of ["u1", "u2", "u3"]) appendUnreadableRun(store, sessionId)
    const ports = { directories: testDirectories(projectRoot), reader, writer }
    await recoverOrphans(ports)
    const [original] = summaries(projectRoot)

    // Only an unsampled identity changes: the counts and the example stay.
    store.deleteAggregate("session:u3")
    appendUnreadableRun(store, "u4")
    await recoverOrphans(ports)
    const changed = summaries(projectRoot)
    expect(changed.map(({ payload }) => [payload.digest, payload.repeatScans, payload.failedSessions])).toEqual([
      [original?.payload.digest, 0, 3],
      [expect.not.stringMatching(String(original?.payload.digest)), 0, 3],
    ])

    for (const sessionId of ["u1", "u2", "u4"]) store.deleteAggregate(`session:${sessionId}`)
    await recoverOrphans(ports)
    await recoverOrphans(ports)
    expect(summaries(projectRoot)).toHaveLength(2)
    const cleared = summaries(projectRoot, "recover orphaned child run failures cleared")
    expect(cleared).toHaveLength(1)
    expect(cleared[0]).toMatchObject({ type: "log.info", payload: { digest: changed[1]?.payload.digest, repeatScans: 0 } })

    appendUnreadableRun(store, "u5")
    await recoverOrphans(ports)
    const recurred = summaries(projectRoot)
    expect(recurred).toHaveLength(3)
    expect(recurred.at(-1)).toMatchObject({ sessionId: "u5", payload: { repeatScans: 0, failedSessions: 1 } })
    store.close()
  })

  test("records a decoder failure that is no invariant at WARN by its class, and propagates a read the store did not serve", async () => {
    const { projectRoot, store, reader, writer } = await publishRunningChild({ logged: true })
    appendUnreadableRun(store, "odd")
    const ports = { directories: testDirectories(projectRoot), reader, writer }
    const history = installedChildSessionHistory()
    const loadRuns = history.loadRuns
    const failWith = (error: Error) => spyOn(history, "loadRuns").mockImplementation((events) => {
      if (events[0]?.sessionId === "odd") throw error
      return loadRuns(events)
    })
    {
      using _decoder = failWith(new TypeError(PAYLOAD_MARKER))
      await recoverOrphans(ports)
    }
    expect(summaries(projectRoot)).toEqual([expect.objectContaining({
      type: "log.warn",
      sessionId: "odd",
      payload: expect.objectContaining({ failures: [expect.objectContaining({ kind: "other", errorClass: "TypeError", sessions: 1 })] }),
    })])
    const before = logText(projectRoot)
    for (const error of [new StateRequestNotServedError("refused"), new DOMException("stopped", "AbortError")]) {
      using _decoder = failWith(error)
      await expect(recoverOrphans(ports)).rejects.toThrow()
    }
    expect(summaries(projectRoot)).toHaveLength(1)
    expect(logText(projectRoot)).toContain(before.split("\n").find((line) => line.includes(SUMMARY_MESSAGE)) ?? "missing")
    expect(logText(projectRoot)).not.toContain(PAYLOAD_MARKER)
    store.close()
  })

  // A read-only mode refuses the write only where POSIX modes are enforced.
  test.skipIf(!POSIX_FAILURE_STAGING)("settles the healthy child and records one summary per scan when the log directory refuses the record", async () => {
    const { projectRoot, store, reader, writer, manager } = await publishRunningChild({ unreadableRun: true, logged: true })
    removeOwnerPid("child", projectStateDir(projectRoot))
    await manager.updateLifecycleState("child", "inactive")
    const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) })
    mkdirSync(logDir, { recursive: true })
    Log.create({ service: "test" }).info("the sink holds its file open")
    chmodSync(logDir, 0o500)
    try {
      expect(await recoverOrphans({ directories: testDirectories(projectRoot), reader, writer })).toBe(1)
    } finally {
      chmodSync(logDir, 0o700)
    }
    expect(summaries(projectRoot)).toEqual([expect.objectContaining({ type: "log.error", sessionId: "unreadable", payload: expect.objectContaining({ failedSessions: 1, summaryRecord: "unavailable" }) })])
    store.close()
  })
})
