import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type LogHome, resolveDebugLogDirectory } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { reportReads } from "../../../../../../src/orchestration/modules/development/cli/reads.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import type { StoreReadTotalsSchema } from "../../../../../../src/orchestration/session/persistence/storage/store-read-totals.js"
import { FIXTURE_EXECUTION_CWD, temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()
const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 24, 12)

let projectRoot: string
let userDataRoot: string

beforeEach(() => {
  setSystemTime(NOW)
  projectRoot = temporary("reads-project-")
  userDataRoot = join(temporary("reads-account-"), ".flywheel")
})

afterEach(() => { setSystemTime() })

const NONE = [0, 0, 0, 0, 0, 0, 0]
const NO_CONTENT = { text: { rows: 0, bytes: 0 }, node: { rows: 0, bytes: 0 } }

function record(ts: number, role: "state" | "history", project: string, kinds: (typeof StoreReadTotalsSchema.Type)["kinds"], windowMs = HOUR) {
  return { ts, type: "event_store.reads.counted", payload: { role, projectRoot: project, windowMs, kinds } }
}

function writeLog(home: LogHome, records: readonly unknown[]): void {
  const directory = resolveDebugLogDirectory(home)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "2026-12-17T000000000Z-1-0-a.jsonl"), records.map((entry) => `${JSON.stringify(entry)}\n`).join(""))
}

function lifecycle(sessionId: string, lifecycleState: "active" | "inactive", timestamp: number) {
  return buildSessionMetadataAppend(sessionId, { type: "session.lifecycle.changed", version: 1, actor: "flywheel", payload: { lifecycleState, lastUpdated: new Date(timestamp).toISOString() } }, timestamp)
}

function created(sessionId: string, timestamp: number, parentSessionId?: string) {
  const common = { label: sessionId, lifecycleState: "inactive" as const, executionCwd: FIXTURE_EXECUTION_CWD, lastUpdated: new Date(timestamp).toISOString(), conversationId: sessionId }
  return buildSessionMetadataAppend(sessionId, buildSessionCreatedFact(parentSessionId
    ? { ...common, kind: "subagent", command: "subagent", launchedFrom: { parentSessionId, toolUseId: "tool" } }
    : { ...common, kind: "chat", command: "chat" }), timestamp)
}

function writeStore(facts: Parameters<ReturnType<typeof createSqliteEventStore>["appendBatch"]>[0]): void {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  store.appendBatch(facts)
  store.close()
}

/** The report's lines, with each run of spaces as one. */
function report(): string[] {
  using log = spyOn(console, "log").mockImplementation(() => {})
  reportReads({ ...projectFolders(projectRoot), userDataRoot })
  return log.mock.calls.flatMap(([text]) => String(text).split("\n")).map((line) => line.replaceAll(/\s+/g, " ").trim())
}

test("sums this project's records of both logs by kind, family, and age, and states the period they cover within the 7 days", () => {
  writeStore([created("chat", NOW)])
  writeLog({ stateDir: projectStateDir(projectRoot) }, [
    record(NOW - 8 * DAY, "state", projectRoot, { chat: { sessions: [9, 0, 0, 0, 0, 0, 0], families: {}, content: NO_CONTENT } }),
    record(NOW - 2 * DAY, "state", projectRoot, { chat: { sessions: [1, 0, 0, 1, 0, 0, 0], families: { said: { rows: [4, 0, 1, 1, 1, 1, 0], bytes: [1_000_000, 0, 0, 500_000, 0, 0, 0] } }, content: { ...NO_CONTENT, text: { rows: 3, bytes: 2_000_000 } } } }, 12 * DAY),
    { ts: NOW, type: "event_store.reads.counted", payload: { role: "state" } },
    { ts: NOW, type: "log.info", payload: {} },
  ])
  writeLog({ userDataRoot }, [
    record(NOW, "history", projectRoot, {
      chat: { sessions: NONE, families: { said: { rows: [0, 0, 0, 0, 0, 0, 2], bytes: [0, 0, 0, 0, 0, 0, 500_000] } }, content: NO_CONTENT },
      workspace: { sessions: NONE, families: { noted: { rows: [1, 0, 0, 0, 0, 0, 0], bytes: [0, 0, 0, 0, 0, 0, 0] } }, content: NO_CONTENT },
    }),
    record(NOW, "history", "/scratch/other-project", { chat: { sessions: [7, 0, 0, 0, 0, 0, 0], families: {}, content: NO_CONTENT } }),
  ])

  const lines = report()
  expect(lines).toContain("state: 1 record, 2026-12-17 12:00 to 2026-12-22 12:00 UTC (5.0 days)")
  expect(lines).toContain("history: 1 record, 2026-12-24 11:00 to 2026-12-24 12:00 UTC (0.0 days)")
  expect(lines).toContain("1 record could not be read and is not counted.")
  expect(lines).toContain("kind family rows MB >1d >2d >7d >30d >90d")
  expect(lines).toContain("chat said 10 2.0 60% 50% 40% 30% 20%")
  expect(lines).toContain("chat (tool text) 3 2.0 - - - - -")
  expect(lines).toContain("chat (sessions) 2 - 50% 50% 0% 0% 0%")
  expect(lines).toContain("workspace noted 1 0.0 0% 0% 0% 0% 0%")
  expect(lines).toContain("2026-12-22 8 1.5 50% 38% 25% 13% 0%")
  expect(lines).toContain("2026-12-24 3 0.5 67% 67% 67% 67% 67%")
})

test("counts each time a readable chat was opened again by the idle time since its newest fact, from the first such chat on", () => {
  const start = NOW - 200 * DAY
  const idleDays = [0.5, 1.5, 3, 6, 10, 40, 95]
  let at = start
  const chat = [created("chat", at), lifecycle("chat", "active", at + 1), lifecycle("chat", "inactive", at + 2)]
  for (const days of idleDays) {
    at += days * DAY
    chat.push(lifecycle("chat", "active", at), lifecycle("chat", "inactive", at))
  }
  const retired = [{ ...created("retired", start - 10 * DAY), version: 3 }, lifecycle("retired", "active", start - 5 * DAY)]
  writeStore([...retired, ...chat, created("child", start, "chat"), lifecycle("child", "active", start + 5 * DAY)])

  const lines = report()
  expect(lines).toContain("No reads are recorded for the last 7 days.")
  expect(lines).toContain("Sessions opened again, by idle days before (since 2026-06-07): 1-2: 1, 2-7: 2, 7-30: 1, 30-90: 1, over 90: 1")
})
