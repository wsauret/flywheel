import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import { formatEventSearchMatch } from "../../../../../../src/cli/events/event-search-format"
import {
  listEventTypes,
  rowTimestamp,
  rowType,
  searchEvents,
  type EventSearchRow,
} from "../../../../../../src/infra/substrate/store/search/event-search"
import { resolveDebugLogDirectory } from "../../../../../../src/infra/diagnostics/debug-log"
import * as debugLog from "../../../../../../src/infra/diagnostics/debug-log"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { planStoredImage } from "../../../../../../src/infra/substrate/stored-images"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

describe("event search", () => {
  let tmpDir: string | null = null

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = null
  })

  it.each(["asc", "desc"] as const)("retains at most the requested top rows while scanning unordered logs in %s order", (order) => {
    const baseDir = tempWorkspace()
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, "session")
    store.close()
    let scanned = 0
    let largestSort = 0
    const originalSort = Array.prototype.sort
    const logScan = spyOn(debugLog, "scanDebugLogFiles").mockImplementation(function* () {
      for (let i = 10_000; i > 0; i--) {
        scanned += 1
        yield { ts: i, type: "log.info" }
      }
    })
    const sort = spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare) {
      largestSort = Math.max(largestSort, this.length)
      return originalSort.call(this, compare)
    })
    try {
      const matches = searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 3 }).matches
      expect(matches.map(rowTimestamp)).toEqual(order === "asc" ? [1, 2, 3] : [10_000, 9999, 9998])
      expect(scanned).toBe(10_000)
      expect(largestSort).toBe(3)
    } finally {
      logScan.mockRestore()
      sort.mockRestore()
    }
  })

  it("preserves timestamp ties, store precedence, and log file order for limited and unlimited merges", () => {
    const baseDir = tempWorkspace()
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    for (const ts of [3000, 3000, 5000, 1000]) appendModelResponse(store, "session", ts, "ok")
    store.close()
    writeDebugLog(baseDir, [
      { ts: 3000, type: "log.a" }, { ts: 1000, type: "log.early" },
      { ts: 3000, type: "log.b" }, { ts: 5000, type: "log.late" },
    ])
    fs.writeFileSync(path.join(resolveDebugLogDirectory({ stateDir: projectStateDir(baseDir) }), "2026-02.jsonl"), '{"ts":3000,"type":"log.c"}')
    const label = (row: EventSearchRow) => row.source === "store" ? `s${row.fact.position}` : row.record.type
    for (const order of ["asc", "desc"] as const) {
      const all = searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 0 }).matches
      expect(all.map(label)).toEqual(order === "asc"
        ? ["s4", "log.early", "s1", "s2", "log.a", "log.b", "log.c", "s3", "log.late"]
        : ["s3", "log.late", "s2", "s1", "log.a", "log.b", "log.c", "s4", "log.early"])
      for (const limit of [3, 5, 20]) {
        expect(searchEvents({ stateDir: projectStateDir(baseDir), order, limit }).matches).toEqual(all.slice(0, limit))
      }
    }
  })

  it("uses logarithmic comparator work and one final sort for ascending logs searched latest-first", () => {
    const baseDir = tempWorkspace()
    const count = 8192
    const limit = 256
    let timestampReads = 0
    let resultSorts = 0
    const originalSort = Array.prototype.sort
    const record = (timestamp: number) => ({
      get ts() { timestampReads += 1; return timestamp },
      type: `log.${timestamp}`,
    })
    const logScan = spyOn(debugLog, "scanDebugLogFiles").mockImplementation(function* () {
      for (let i = 0; i < count; i++) yield record(i)
    })
    const sort = spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare) {
      if (this.length === limit) resultSorts += 1
      return originalSort.call(this, compare)
    })
    try {
      const matches = searchEvents({ stateDir: projectStateDir(baseDir), order: "desc", limit }).matches
      expect(timestampReads).toBeLessThan(count * (4 * Math.ceil(Math.log2(limit)) + 8))
      expect(resultSorts).toBe(1)
      expect(matches.map(rowType)).toEqual(Array.from({ length: limit }, (_, i) => `log.${count - i - 1}`))
    } finally {
      logScan.mockRestore()
      sort.mockRestore()
    }
  })

  it.each(["asc", "desc"] as const)("keeps log arrival ties stable through heap replacements in %s order", (order) => {
    const baseDir = tempWorkspace()
    const logScan = spyOn(debugLog, "scanDebugLogFiles").mockImplementation(function* () {
      for (let i = 0; i < 600; i++) yield { ts: i % 7, type: `log.${i}` }
    })
    try {
      const all = searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 0 }).matches
      for (const limit of [1, 80, 256]) expect(searchEvents({ stateDir: projectStateDir(baseDir), order, limit }).matches).toEqual(all.slice(0, limit))
      expect(all.filter((row) => rowTimestamp(row) === 3).map(rowType))
        .toEqual(Array.from({ length: 86 }, (_, i) => `log.${3 + i * 7}`))
    } finally {
      logScan.mockRestore()
    }
  })

  it("preserves stable-sort equality for overflowing numeric log timestamps", () => {
    const baseDir = tempWorkspace()
    const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(baseDir) })
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(path.join(logDir, "overflow.jsonl"), '{"ts":1e999,"type":"log.first"}\n{"ts":1e999,"type":"log.second"}')
    for (const order of ["asc", "desc"] as const) {
      const all = searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 0 }).matches
      expect(all.map(rowType)).toEqual(["log.first", "log.second"])
      expect(searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 1 }).matches).toEqual(all.slice(0, 1))
    }
  })

  it("keeps the full around envelope before type filtering or limiting and preserves missing-anchor rules", () => {
    const baseDir = tempWorkspace()
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, "session")
    appendOutputSnapshot(store, "session", "snapshot")
    store.close()
    writeDebugLog(baseDir, [
      { ts: 4000, type: "log.info" }, { ts: 4001, type: "log.info" },
      { ts: 4500, type: "log.info" }, { ts: 6000, type: "log.info" },
    ])
    const query = { stateDir: projectStateDir(baseDir), aroundPosition: 2, aroundRadius: 1, typePatterns: ["log.info"], order: "desc" as const }
    const all = searchEvents({ ...query, limit: 0 }).matches
    expect(all.map(rowTimestamp)).toEqual([4500, 4001, 4000])
    expect(searchEvents({ ...query, limit: 1 }).matches).toEqual(all.slice(0, 1))
    expect(searchEvents({ ...query, aroundPosition: 99, limit: 0 }).matches).toEqual([])
    expect(searchEvents({ stateDir: projectStateDir(baseDir), afterPosition: 2, typePatterns: ["log.info"], limit: 0 }).matches.map(rowTimestamp))
      .toEqual([4001, 4500, 6000])
    // A position past the last row anchors at the newest row (5000), so only
    // later log records remain.
    expect(searchEvents({ stateDir: projectStateDir(baseDir), afterPosition: 99, limit: 0 }).matches.map(rowTimestamp))
      .toEqual([6000])
    expect(listEventTypes({ stateDir: projectStateDir(baseDir), afterPosition: 99, typePatterns: ["log.info"] }).types.map((type) => type.count))
      .toEqual([1])
  })

  it("anchors --after in a position gap at the row before it", () => {
    const baseDir = tempWorkspace()
    const dbPath = resolveEventStoreDbFile(projectStateDir(baseDir))
    const store = createSqliteEventStore(dbPath)
    appendModelResponses(store, "session")
    appendOutputSnapshot(store, "session", "snapshot")
    store.close()
    const db = new Database(dbPath)
    db.run("delete from event where position = 2")
    db.close()
    writeDebugLog(baseDir, [{ ts: 2500, type: "log.info" }, { ts: 3500, type: "log.info" }])

    expect(searchEvents({ stateDir: projectStateDir(baseDir), afterPosition: 2, typePatterns: ["log.info"], limit: 0 }).matches.map(rowTimestamp))
      .toEqual([3500])
  })

  it("matches a pattern against the printed ISO time of store facts and log records", () => {
    const baseDir = tempWorkspace()
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, "session")
    store.close()
    writeDebugLog(baseDir, [{ ts: 3500, type: "log.info" }])

    for (const [pattern, timestamp] of [["1970-01-01T00:00:03.000Z", 3000], ["00:00:03.500", 3500]] as const) {
      const matches = searchEvents({ stateDir: projectStateDir(baseDir), pattern, limit: 0 }).matches
      expect(matches.map(rowTimestamp)).toEqual([timestamp])
      expect(formatEventSearchMatch(matches[0]!, {})).toContain(pattern)
    }
  })

  it("summarizes what a transport added to a request, and names what it sent by itself and what it did not state", () => {
    const baseDir = tempWorkspace()
    const sessionId = "transport-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    store.append({
      aggregateId: `provider_request_audit:${sessionId}`, type: "model.response_received", version: 3, timestamp: 3000, actor: "provider", sessionId,
      payload: {
        requestId: "req-engine", identity: { providerSessionKey: "p" }, turn: 1, outcome: "ok", durationMs: 5,
        transportContext: {
          identity: "claude-engine",
          additions: [{ part: "system", kind: "billing", at: 0 }, { part: "message", kind: "reminder:environment", at: 2 }, { part: "header", kind: "anthropic-beta", value: "oauth-2025-04-20" }],
          hiddenRequests: [{ source: "message_start", status: 200, inputTokens: 12 }, { source: "retry-line:thinking-signature" }],
          notRecorded: ["cache_control count"],
        },
      },
    })
    store.close()

    const [match] = searchEvents({ stateDir: projectStateDir(baseDir), sessionId, typePatterns: ["model.response"] }).matches
    expect(formatEventSearchMatch(match!)).toContain(
      "added-by=claude-engine added=system:billing@0,message:reminder:environment@2,header:anthropic-beta=oauth-2025-04-20"
      + " hidden=message_start(status=200 in=12),retry-line:thinking-signature(status=not-recorded in=not-recorded) not-recorded=cache_control count",
    )
  })

  it("labels shared types across sessions and excludes other sessions from both sources when filtered", () => {
    const baseDir = tempWorkspace()
    const sessionId = "list-types-merged-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, sessionId)
    store.append({ aggregateId: "other", type: "other.note", version: 1, timestamp: 5000, actor: "test", sessionId: "other", payload: {} })
    store.close()
    writeDebugLog(baseDir, [
      { ts: 3600, sessionId, type: "log.info", payload: { message: "session resumed" } },
      { ts: 3700, sessionId: "other", type: "log.warn", payload: { message: "other" } },
      { ts: 6000, sessionId: "other", type: "model.response_received", actor: "provider", payload: { requestId: "req-log" } },
    ])

    const result = listEventTypes({ stateDir: projectStateDir(baseDir) })
    expect(result.storeFound).toBe(true)

    expect(result.types).toEqual([
      { type: "log.info", sources: ["log"], count: 1, firstTimestamp: 3600, lastTimestamp: 3600 },
      { type: "log.warn", sources: ["log"], count: 1, firstTimestamp: 3700, lastTimestamp: 3700 },
      {
        type: "model.response_received",
        sources: ["store", "log"],
        count: 3,
        firstPosition: 1,
        lastPosition: 2,
        firstTimestamp: 3000,
        lastTimestamp: 6000,
      },
      {
        type: "other.note", sources: ["store"], count: 1,
        firstPosition: 3, lastPosition: 3, firstTimestamp: 5000, lastTimestamp: 5000,
      },
    ])

    expect(listEventTypes({ stateDir: projectStateDir(baseDir), sessionId }).types).toEqual([
      { type: "log.info", sources: ["log"], count: 1, firstTimestamp: 3600, lastTimestamp: 3600 },
      {
        type: "model.response_received", sources: ["store"], count: 2,
        firstPosition: 1, lastPosition: 2, firstTimestamp: 3000, lastTimestamp: 4000,
      },
    ])
  })

  it("windows both sources by the store window's timestamps for --around", () => {
    const baseDir = tempWorkspace()
    const sessionId = "around-merged-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, sessionId)
    appendOutputSnapshot(store, sessionId, "bad request")
    store.close()
    writeDebugLog(baseDir, [
      { ts: 3500, sessionId, type: "model.stream.event_observed", actor: "provider", payload: streamEventPayload() },
      { ts: 3600, sessionId, type: "log.info", payload: { message: "session resumed" } },
      { ts: 9000, sessionId, type: "log.info", payload: { message: "long after the window" } },
    ])

    const result = searchEvents({
      stateDir: projectStateDir(baseDir),
      sessionId,
      aroundPosition: 2,
      aroundRadius: 1,
    })

    expect(result.matches.map((row) => [row.source, rowType(row), rowTimestamp(row)])).toEqual([
      ["store", "model.response_received", 3000],
      ["log", "model.stream.event_observed", 3500],
      ["log", "log.info", 3600],
      ["store", "model.response_received", 4000],
      ["store", "output.snapshot.recorded", 5000],
    ])
  })

  it("filters both sources by stream type and reports the provider heartbeat gap", () => {
    const baseDir = tempWorkspace()
    const sessionId = "typed-merged-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendStreamTelemetry(store, sessionId)
    appendModelResponse(store, sessionId, 4000, "ok")
    store.close()
    writeDebugLog(baseDir, [
      { ts: 3700, sessionId, type: "model.stream.event_observed", actor: "provider", payload: streamEventPayload() },
      { ts: 3800, sessionId, type: "log.info", payload: { message: "not a stream fact" } },
    ])

    const result = searchEvents({ stateDir: projectStateDir(baseDir), sessionId, typePatterns: ["model.stream"] })

    expect(result.matches.map((row) => [row.source, rowType(row)])).toEqual([
      ["store", "model.stream.event_observed"],
      ["log", "model.stream.event_observed"],
    ])
    const heartbeat = formatEventSearchMatch(result.matches[0]!)
    expect(heartbeat).toContain("source=provider kind=ping")
    expect(heartbeat).toContain("gap=5000ms")
  })

  it("reports provider failures, warnings and errors from both sources with --errors", () => {
    const baseDir = tempWorkspace()
    const sessionId = "errors-merged-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendModelResponses(store, sessionId)
    store.close()
    writeDebugLog(baseDir, [
      { ts: 4500, sessionId, type: "log.error", payload: { message: "stream sink failed" } },
      { ts: 4600, sessionId, type: "log.warn", payload: { message: "retrying provider call" } },
      { ts: 4700, sessionId, type: "log.info", payload: { message: "not a failure" } },
    ])

    const result = searchEvents({ stateDir: projectStateDir(baseDir), sessionId, errorsOnly: true })

    expect(result.matches.map(rowType)).toEqual(["model.response_received", "log.error", "log.warn"])
    expect(result.matches[0]).toMatchObject({ source: "store", fact: { payload: { outcome: "fatal_error" } } })
    expect(formatEventSearchMatch(result.matches[0]!)).toContain("error=ProviderError:bad request")
    expect(formatEventSearchMatch(result.matches[1]!)).toContain("stream sink failed")
  })

  it("finds no events until a provider stream completion appears in the log without a store", () => {
    const baseDir = tempWorkspace()
    const sessionId = "stream-completion-session"
    expect(searchEvents({ stateDir: projectStateDir(baseDir), pattern: "anything" })).toMatchObject({
      storeFound: false, logFilesFound: false, matches: [],
    })
    writeDebugLog(baseDir, [
      { ts: 2000, sessionId, type: "model.stream.completed", version: 3, actor: "provider", payload: { requestId: "new", turn: 1, durationMs: 40, eventCount: 3, outcome: "ok", lastEventKind: "done", stallCount: 2 } },
    ])

    const result = searchEvents({ stateDir: projectStateDir(baseDir), sessionId, typePatterns: ["model.stream.completed"] })

    expect(result.storeFound).toBe(false)
    expect(result.logFilesFound).toBe(true)
    expect(result.matches.map(rowType)).toEqual(["model.stream.completed"])
    const line = formatEventSearchMatch(result.matches[0]!)
    expect(line).toContain("stream completed request=new outcome=ok")
    expect(line).toContain("stalls=2")
  })

  it("surfaces loop starvation on stream summaries", () => {
    const baseDir = tempWorkspace()
    const sessionId = "loop-lag-session"
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    appendStreamSummary(store, sessionId, 12_345)
    store.close()

    const result = searchEvents({ stateDir: projectStateDir(baseDir), sessionId, typePatterns: ["model.stream.summary"] })

    expect(result.matches.map(rowType)).toEqual(["model.stream.summary.recorded"])
    expect(formatEventSearchMatch(result.matches[0]!)).toContain("loopLag=12345ms")
  })

  it("names the agent, the attempt, and the counts of each workflow fact", () => {
    const baseDir = tempWorkspace()
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    const identity = { attemptId: "implement", agentName: "Implement", definitionId: "fly.implement", workflowDefinitionId: "implement" }
    const attempt = { id: "review", definitionId: "fly.review", agentName: "Review", status: "queued" }
    const mutation = { timestamp: 1, action: "insert", actor: "flywheel", reason: "resume", attemptIds: ["review"] }
    const facts = [
      { type: "handoff.written", version: 2, payload: { ...identity, content: { summary: "done" }, bytes: 18, sha256: "a".repeat(64), preview: "done" }, summary: "handoff written Implement attempt=implement definition=fly.implement preview=done" },
      { type: "handoff.validated", version: 2, payload: { ...identity, status: "failed", issues: [{ path: "summary", message: "empty" }] }, summary: "handoff failed Implement issues=1" },
      { type: "queue.created", version: 10, payload: { rows: { attempts: [attempt, attempt], cursor: 0, status: "running", mutationLog: [] } }, summary: "queue created status=running attempts=2" },
      { type: "queue.mutated", version: 11, payload: { mutation, insertions: [{ index: 1, attempt }], removedAttemptIds: ["a", "b"] }, summary: "queue mutated action=insert inserted=1 removed=2" },
      { type: "step.status.changed", version: 2, payload: { attemptId: "review", previousStatus: "queued", status: "running", reason: "started" }, summary: "attempt review queued->running reason=started" },
      { type: "model.usage.measured", version: 6, payload: { attemptId: "request", coverage: "partial", tokens: { input: 3, output: 2, cacheRead: 1 } }, summary: "usage attempt=request coverage=partial in=3 out=2 cacheRead=1" },
    ]
    for (const [index, { type, version, payload }] of facts.entries()) store.append({ aggregateId: "s", type, version, timestamp: index + 1, actor: "flywheel", sessionId: "s", payload })
    store.close()

    const lines = searchEvents({ stateDir: projectStateDir(baseDir) }).matches.map((row) => formatEventSearchMatch(row))
    expect(lines).toEqual(facts.map(({ summary }) => expect.stringContaining(summary)))
  })

  it("completes over a stored image whose content tree is gone and shows its reference", () => {
    const baseDir = tempWorkspace()
    const dbPath = resolveEventStoreDbFile(projectStateDir(baseDir))
    const store = createSqliteEventStore(dbPath)
    const image = planStoredImage({ type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" })
    store.append({
      aggregateId: "conversation:c", type: "chat.entries.appended", version: 9, actor: "flywheel", sessionId: "s", timestamp: 1,
      sessionContentNodes: image.nodes,
      payload: { conversationId: "c", entries: [
        { kind: "message", id: "u", parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: { kind: "user", content: [{ type: "text", text: "see shot" }, image.stored] } },
      ] },
    })
    store.close()
    const db = new Database(dbPath)
    db.run("delete from tool_content")
    db.close()

    const [match] = searchEvents({ stateDir: projectStateDir(baseDir), pattern: "see shot", typePatterns: ["chat.entries.appended"] }).matches
    expect(match?.source === "store" ? JSON.stringify(match.fact.payload) : "").toContain('"type":"image_reference"')
  })

  function tempWorkspace(): string {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-event-search-"))
    return tmpDir
  }
})

function writeDebugLog(baseDir: string, records: readonly object[]): void {
  const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(baseDir) })
  fs.mkdirSync(logDir, { recursive: true })
  fs.writeFileSync(
    path.join(logDir, "2026-01-01T000000000Z-1-test.jsonl"),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  )
}

function streamEventPayload() {
  return {
    requestId: "request-log-1",
    conversationId: "conversation-1",
    turn: 1,
    sequence: 3,
    source: "provider",
    kind: "content_block_delta",
    elapsedMs: 1500,
    sincePreviousMs: 120,
    metadata: {},
  }
}

function appendStreamTelemetry(store: ReturnType<typeof createSqliteEventStore>, sessionId: string): void {
  store.append({
    aggregateId: `provider_request_audit:${sessionId}`,
    type: "model.stream.event_observed",
    version: 1,
    timestamp: 3500,
    actor: "provider",
    sessionId,
    payload: {
      requestId: "request-1",
      conversationId: "conversation-1",
      turn: 1,
      sequence: 7,
      source: "provider",
      kind: "ping",
      elapsedMs: 12_000,
      sincePreviousMs: 5_000,
      metadata: { heartbeat: true },
    },
  })
}

function appendStreamSummary(store: ReturnType<typeof createSqliteEventStore>, sessionId: string, loopLagMs: number): void {
  store.append({
    aggregateId: `provider_request_audit:${sessionId}`,
    type: "model.stream.summary.recorded",
    version: 3,
    timestamp: 4200,
    actor: "flywheel",
    sessionId,
    payload: {
      requestId: "request-1",
      identity: { providerSessionKey: "conversation-1" },
      turn: 1,
      rawEventCount: 10,
      firstVisibleDeltaMs: 500,
      loopLagMs,
      interDelta: { p90Ms: 100 },
      watchdog: { thinkingStallCount: 0 },
    },
  })
}

function appendModelResponses(store: ReturnType<typeof createSqliteEventStore>, sessionId: string): void {
  appendModelResponse(store, sessionId, 3000, "ok")
  appendModelResponse(store, sessionId, 4000, "fatal_error")
}

function appendOutputSnapshot(
  store: ReturnType<typeof createSqliteEventStore>,
  sessionId: string,
  message: string,
): void {
  store.append({
    aggregateId: `output:${sessionId}`,
    type: "output.snapshot.recorded",
    version: 1,
    timestamp: 5000,
    actor: "flywheel",
    sessionId,
    payload: {
      blocks: [{ kind: "assistant", message }],
    },
  })
}

function appendModelResponse(
  store: ReturnType<typeof createSqliteEventStore>,
  sessionId: string,
  timestamp: number,
  outcome: "ok" | "fatal_error",
): void {
  store.append({
    aggregateId: `provider_request_audit:${sessionId}`,
    type: "model.response_received",
    version: 3,
    timestamp,
    actor: "provider",
    sessionId,
    payload: {
      requestId: `req-${timestamp}`,
      identity: { providerSessionKey: "conversation-1" },
      turn: 1,
      outcome,
      durationMs: 25,
      ...(outcome === "fatal_error" ? { error: { tag: "ProviderError", message: "bad request" } } : {}),
    },
  })
}
