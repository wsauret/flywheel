import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { runEventEvidence } from "../../../../src/cli/events/event-evidence"
import { runMaintain } from "../../../../src/cli/events/event-maintain"
import { runEventSearch } from "../../../../src/cli/events/event-search"
import { MAX_TIMEOUT_SECONDS } from "../../../../src/cli/events/event-search-args"
import * as hardExitClock from "../../../../src/infra/process/workers/hard-exit-clock"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { resolveDebugLogDirectory } from "../../../../src/infra/diagnostics/debug-log"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state"
import { temporaryDirectories, testDirectories, projectFolders } from "../../../helpers/directories"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()

afterEach(() => {
  process.exitCode = 0
})

/** Runs the command without starting its hard-exit Worker clock and returns
 *  the clock's timeout message and what the command printed. */
async function runCommand(
  args: string[],
  projectRoot = temporaryDirectory("event-search-command-"),
): Promise<{ readonly timeoutMessage: string | undefined; readonly err: string; readonly out: string }> {
  const err: string[] = []
  const out: string[] = []
  const clock = spyOn(hardExitClock, "startHardExitClock").mockImplementation(() => ({ cancel: async () => {} }))
  const error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(" ")) })
  const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(" ")) })
  try {
    await runEventSearch(args, projectFolders(projectRoot))
    return { timeoutMessage: clock.mock.calls[0]?.[1], err: err.join("\n"), out: out.join("\n") }
  } finally {
    clock.mockRestore()
    error.mockRestore()
    log.mockRestore()
  }
}

describe("events search timeout guidance", () => {
  test("suggests a longer timeout only while one is allowed", async () => {
    const belowMaximum = MAX_TIMEOUT_SECONDS - 1
    expect((await runCommand(["--list-types", "--timeout", String(belowMaximum)])).timeoutMessage).toBe(
      `events search timed out after ${belowMaximum}s. Narrow it with --session, --type, --since/--until, or --after/--around, or raise --timeout.\n`,
    )
    const atMaximum = (await runCommand(["--list-types", "--timeout", String(MAX_TIMEOUT_SECONDS)])).timeoutMessage
    expect(atMaximum).toContain(`timed out after ${MAX_TIMEOUT_SECONDS}s`)
    expect(atMaximum).not.toContain("raise --timeout")
  })

  test("suggests only the narrowing filters the person did not give and the mode takes", async () => {
    expect((await runCommand(["--session", "s", "--type", "x", "--since", "1"])).timeoutMessage).toBe(
      "events search timed out after 30s. Narrow it with --until or --after/--around, or raise --timeout.\n",
    )
    expect((await runCommand(["--gaps", "--session", "s"])).timeoutMessage).toBe(
      "events search timed out after 30s. Narrow it with --since/--until, or raise --timeout.\n",
    )
    expect((await runCommand(["--reconstruct", "r", "--session", "s", "--timeout", String(MAX_TIMEOUT_SECONDS)])).timeoutMessage)
      .toBe(`events search timed out after ${MAX_TIMEOUT_SECONDS}s.\n`)
  })
})

describe("events beside a Flywheel on another system", () => {
  const REASON = "Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project less than a minute ago. Close it there, then open the project again. If it was killed, open the project in a terminal, which can confirm that it ended."

  test.each(["search", "evidence", "maintain"])("events %s says why it reads nothing, and leaves the holder's record", async (command) => {
    const directories = testDirectories(temporaryDirectory("event-other-system-"))
    const { projectRoot } = directories
    prepareWorkspaceState(directories).generation.release()
    const holder = join(projectRoot, ".flywheel", "project-generation.lock.shared.other")
    writeFileSync(holder, JSON.stringify({ pid: 1, owner: "other", system: "another-system" }))
    const err: string[] = []
    using _error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { err.push(parts.map(String).join(" ")) })

    if (command === "search") err.push((await runCommand(["--list-types"], projectRoot)).err)
    else if (command === "evidence") await runEventEvidence(["--session", "s"], directories)
    else await runMaintain(["--stats"], directories)

    expect(err).toEqual([REASON])
    expect(process.exitCode).toBe(1)
    expect(existsSync(holder)).toBe(true)
  })
})

describe("events search error output", () => {
  test("an argument error prints only the message and the help command", async () => {
    const { err } = await runCommand(["--limit", "1e0"])
    expect(err.trimEnd()).toBe("--limit requires a non-negative integer\nRun 'flywheel events search --help' for usage.")
    expect(process.exitCode).toBe(1)
  })

  test("refuses an earlier generation before any search or request-index lookup changes its sidecars", async () => {
    const { projectRoot } = testDirectories(temporaryDirectory("event-search-old-"))
    const dbPath = resolveEventStoreDbFile(projectStateDir(projectRoot))
    mkdirSync(join(projectRoot, ".flywheel"))
    const source = join(projectRoot, "source.sqlite")
    createSqliteEventStore(source).close()
    const db = new Database(source)
    const members = ["", "-wal", "-shm"]
    try {
      db.exec("pragma user_version = 1; pragma journal_mode = wal; pragma wal_checkpoint(truncate); drop index event_request_idx")
      for (const suffix of members) copyFileSync(source + suffix, dbPath + suffix)
    } finally {
      db.close()
    }
    const snapshot = () => members.map((suffix) => readFileSync(dbPath + suffix))
    const before = snapshot()
    for (const args of [["--request", "r"], ["--count"], ["--list-types"], ["--gaps"], ["--session", "s", "--reconstruct", "r"]]) {
      process.exitCode = 0
      const { err, out } = await runCommand(args, projectRoot)
      expect(err).toContain("epoch 1")
      expect(err).toContain("Move the .flywheel folder of the project aside")
      expect(err).not.toContain("request-id index")
      expect({ out, exitCode: process.exitCode }).toEqual({ out: "", exitCode: 1 })
      expect(snapshot()).toEqual(before)
    }
  })
})

function currentProject(prefix: string): string {
  const directories = testDirectories(temporaryDirectory(prefix))
  prepareWorkspaceState(directories).generation.release()
  return directories.projectRoot
}

describe("events search --count", () => {
  test("--json prints one JSON object per group, or one total without a group", async () => {
    const projectRoot = currentProject("event-search-count-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    for (const [index, type] of ["a.note", "b.note", "a.note"].entries()) {
      store.append({ aggregateId: "s", type, version: index + 1, timestamp: index + 1, actor: "test", sessionId: "s", payload: {} })
    }
    store.close()
    expect((await runCommand(["--count", "type", "--json"], projectRoot)).out)
      .toBe('{"type":"a.note","count":2}\n{"type":"b.note","count":1}')
    expect((await runCommand(["--count", "--json", "note"], projectRoot)).out).toBe('{"count":3}')
  })
})

describe("events search --limit", () => {
  test("says when the limit cuts the result and how to see the rest, and says nothing when it does not", async () => {
    const projectRoot = currentProject("event-search-limit-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    for (const index of [1, 2, 3]) store.append({ aggregateId: "s", type: "a.note", version: index, timestamp: index, actor: "test", sessionId: "s", payload: {} })
    store.close()
    const oldest = "Only the oldest 2 match(es) are shown; more exist. Use --limit 0 for every match, or --latest for the newest first."

    const text = (await runCommand(["--limit", "2"], projectRoot)).out.split("\n")
    expect(text).toHaveLength(4)
    expect(text[0]).toStartWith("2 match(es) in ")
    expect(text[1]).toBe(oldest)
    const json = await runCommand(["--limit", "2", "--json"], projectRoot)
    expect(json.out.split("\n").map((line) => JSON.parse(line).timestamp)).toEqual([1, 2])
    expect(json.err).toBe(oldest)
    const latest = await runCommand(["--limit", "2", "--latest", "--json"], projectRoot)
    expect(latest.out.split("\n").map((line) => JSON.parse(line).timestamp)).toEqual([3, 2])
    expect(latest.err).toBe("Only the newest 2 match(es) are shown; more exist. Use --limit 0 for every match.")
    for (const limit of ["3", "0"]) {
      const whole = await runCommand(["--limit", limit, "--json"], projectRoot)
      expect({ rows: whole.out.split("\n").length, err: whole.err }).toEqual({ rows: 3, err: "" })
    }
  })
})

describe("events search --request", () => {
  const hint = "The request-id index is not built; run `flywheel events maintain --build-request-index` while the project is closed for fast --request searches."

  test("without the index, a search across sessions prints one hint and the same rows", async () => {
    const projectRoot = currentProject("event-search-request-")
    const dbPath = resolveEventStoreDbFile(projectStateDir(projectRoot))
    const store = createSqliteEventStore(dbPath)
    for (const [index, requestId] of ["r1", "r2", "r1"].entries()) {
      store.append({ aggregateId: "s", type: "a.note", version: index + 1, timestamp: index + 1, actor: "test", sessionId: "s", payload: { requestId } })
    }
    store.close()
    const modes = [["--request", "r1", "--json"], ["--count", "--request", "r1"]]
    const indexed = []
    for (const args of modes) indexed.push(await runCommand(args, projectRoot))
    expect(indexed.map(({ err }) => err)).toEqual(["", ""])
    expect(indexed[0]!.out.split("\n").map((line) => JSON.parse(line).timestamp)).toEqual([1, 3])
    const db = new Database(dbPath)
    db.run("drop index event_request_idx")
    db.close()
    for (const [index, args] of modes.entries()) {
      expect(await runCommand(args, projectRoot)).toEqual({ ...indexed[index]!, err: hint })
    }
    expect((await runCommand(["--request", "r1", "--session", "s"], projectRoot)).err).toBe("")
  })
})

/** A project root with debug-log records and no event store. */
function logOnlyProject(): string {
  const projectRoot = temporaryDirectory("event-search-log-only-")
  const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) })
  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, "2026-01-01T000000000Z-1-test.jsonl"), `${JSON.stringify({ ts: 1000, sessionId: "s", type: "log.info", payload: { message: "hello" } })}\n`)
  return projectRoot
}

describe("events search without an event store", () => {
  test("the store-only modes fail and name the missing store", async () => {
    const projectRoot = logOnlyProject()
    const missing = `No Flywheel SQLite event store found at ${resolveEventStoreDbFile(projectStateDir(projectRoot))}`
    for (const args of [["--session", "s", "--reconstruct", "r"], ["--gaps"]]) {
      process.exitCode = 0
      const { err, out } = await runCommand(args, projectRoot)
      expect({ err, out, exitCode: process.exitCode }).toEqual({ err: missing, out: "", exitCode: 1 })
      expect(existsSync(resolveEventStoreDbFile(projectStateDir(projectRoot)))).toBe(false)
    }
  })

  test("the log-searching modes print one notice and search the logs", async () => {
    const projectRoot = logOnlyProject()
    const notice = `No Flywheel SQLite event store found at ${resolveEventStoreDbFile(projectStateDir(projectRoot))}; searching only the debug-log files.`
    for (const [args, firstLine] of [[["hello"], "1 match(es) in "], [["--count"], "1 match(es) in "], [["--list-types"], "1 event type(s) in "]] as const) {
      const { err, out } = await runCommand([...args], projectRoot)
      expect({ err, exitCode: process.exitCode }).toEqual({ err: notice, exitCode: 0 })
      expect(out).toStartWith(firstLine)
      expect(existsSync(resolveEventStoreDbFile(projectStateDir(projectRoot)))).toBe(false)
    }
  })

  test("--around fails because its position window needs the store", async () => {
    const projectRoot = logOnlyProject()
    const { err, out } = await runCommand(["--around", "1"], projectRoot)
    expect(existsSync(resolveEventStoreDbFile(projectStateDir(projectRoot)))).toBe(false)
    expect({ err, out, exitCode: process.exitCode }).toEqual({
      err: `--around needs the Flywheel SQLite event store for its position window; none found at ${resolveEventStoreDbFile(projectStateDir(projectRoot))}`,
      out: "",
      exitCode: 1,
    })
  })
})

describe("events search --show-gaps", () => {
  test("reports gaps from the previous printed row in JSON and in latest-first text", async () => {
    const directories = testDirectories(temporaryDirectory("event-search-gaps-"))
    const { projectRoot } = directories
    const owner = prepareWorkspaceState(directories)
    await using cleanup = new AsyncDisposableStack()
    cleanup.defer(() => owner.generation.release())
    const store = createSqliteEventStore(owner.dbFile)
    cleanup.defer(() => store.close())
    for (const [index, timestamp] of [1000, 1040, 1100].entries()) {
      store.append({ aggregateId: "s", type: "a.note", version: index + 1, timestamp, actor: "test", sessionId: "s", payload: {} })
    }

    const json = await runCommand(["--show-gaps", "--json"], projectRoot)
    expect(json.out.split("\n").map((line) => JSON.parse(line).gapMs)).toEqual([undefined, 40, 60])
    const latest = await runCommand(["--show-gaps", "--latest"], projectRoot)
    expect(latest.out.split("\n").slice(1).map((line) => line.split(" ")[1])).toEqual(["store", "+60ms", "+40ms"])
  })
})
