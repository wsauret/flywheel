import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { runEventSearch } from "../../../../src/cli/events/event-search"
import { MAX_TIMEOUT_SECONDS } from "../../../../src/cli/events/event-search-args"
import * as hardExitClock from "../../../../src/infra/process/workers/hard-exit-clock"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { resolveDebugLogDirectory } from "../../../../src/infra/diagnostics/debug-log"
import { temporaryDirectories } from "../../../helpers/directories"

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
    await runEventSearch(args, projectRoot)
    return { timeoutMessage: clock.mock.calls[0]?.[1], err: err.join("\n"), out: out.join("\n") }
  } finally {
    clock.mockRestore()
    error.mockRestore()
    log.mockRestore()
  }
}

describe("events search timeout guidance", () => {
  test("suggests a longer timeout only while one is allowed", async () => {
    expect((await runCommand(["--list-types", "--timeout", String(MAX_TIMEOUT_SECONDS - 1)])).timeoutMessage).toContain("raise --timeout")
    const atMaximum = (await runCommand(["--list-types", "--timeout", String(MAX_TIMEOUT_SECONDS)])).timeoutMessage
    expect(atMaximum).toContain(`timed out after ${MAX_TIMEOUT_SECONDS}s`)
    expect(atMaximum).not.toContain("raise --timeout")
  })

  test("names only the filters that shrink the scan", async () => {
    const { timeoutMessage } = await runCommand(["--list-types", "--timeout", "30"])
    expect(timeoutMessage).toBe(
      "events search timed out after 30s. Narrow it with --session, --type, --since/--until, or --after/--around, or raise --timeout.\n",
    )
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

describe("events search error output", () => {
  test("an argument error prints the message and the usage", async () => {
    const { err } = await runCommand(["--limit", "1e0"])
    expect(err).toStartWith("--limit requires a non-negative integer\n\nUsage:")
    expect(process.exitCode).toBe(1)
  })

  test("a runtime error prints only its message", async () => {
    const projectRoot = temporaryDirectory("event-search-error-")
    createSqliteEventStore(resolveEventStoreDbFile(projectRoot)).close()
    const { err } = await runCommand(["--session", "no-session", "--reconstruct", "no-request"], projectRoot)
    expect(err).toBe("no provider request no-request in session no-session")
    expect(process.exitCode).toBe(1)
  })
})

describe("events search --count", () => {
  test("--json prints one JSON object per group, or one total without a group", async () => {
    const projectRoot = temporaryDirectory("event-search-count-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectRoot))
    for (const [index, type] of ["a.note", "b.note", "a.note"].entries()) {
      store.append({ aggregateId: "s", type, version: index + 1, timestamp: index + 1, actor: "test", sessionId: "s", payload: {} })
    }
    store.close()
    expect((await runCommand(["--count", "type", "--json"], projectRoot)).out)
      .toBe('{"type":"a.note","count":2}\n{"type":"b.note","count":1}')
    expect((await runCommand(["--count", "--json", "note"], projectRoot)).out).toBe('{"count":3}')
  })
})

describe("events search --request", () => {
  const hint = "The request-id index is not built; run `flywheel events maintain --build-request-index` while the project is closed for fast --request searches."

  test("without the index, a search across sessions prints one hint and the same rows", async () => {
    const projectRoot = temporaryDirectory("event-search-request-")
    const dbPath = resolveEventStoreDbFile(projectRoot)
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
  const logDir = resolveDebugLogDirectory(projectRoot)
  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, "2026-01-01T000000000Z-1-test.jsonl"), `${JSON.stringify({ ts: 1000, sessionId: "s", type: "log.info", payload: { message: "hello" } })}\n`)
  return projectRoot
}

describe("events search without an event store", () => {
  test("every mode leaves the missing store missing", async () => {
    const projectRoot = logOnlyProject()
    for (const args of [["--session", "s", "--reconstruct", "r"], ["--gaps"], ["hello"], ["--count"], ["--list-types"], ["--around", "1"]]) {
      await runCommand(args, projectRoot)
      expect(existsSync(resolveEventStoreDbFile(projectRoot))).toBe(false)
    }
  })

  test("the store-only modes fail and name the missing store", async () => {
    const projectRoot = logOnlyProject()
    const missing = `No Flywheel SQLite event store found at ${resolveEventStoreDbFile(projectRoot)}`
    for (const args of [["--session", "s", "--reconstruct", "r"], ["--gaps"]]) {
      process.exitCode = 0
      const { err, out } = await runCommand(args, projectRoot)
      expect({ err, out, exitCode: process.exitCode }).toEqual({ err: missing, out: "", exitCode: 1 })
    }
  })

  test("the log-searching modes print one notice and search the logs", async () => {
    const projectRoot = logOnlyProject()
    const notice = `No Flywheel SQLite event store found at ${resolveEventStoreDbFile(projectRoot)}; searching only the debug-log files.`
    for (const [args, firstLine] of [[["hello"], "1 match(es) in "], [["--count"], "1 match(es) in "], [["--list-types"], "1 event type(s) in "]] as const) {
      const { err, out } = await runCommand([...args], projectRoot)
      expect({ err, exitCode: process.exitCode }).toEqual({ err: notice, exitCode: 0 })
      expect(out).toStartWith(firstLine)
    }
  })

  test("--around fails because its position window needs the store", async () => {
    const projectRoot = logOnlyProject()
    const { err, out } = await runCommand(["--around", "1"], projectRoot)
    expect({ err, out, exitCode: process.exitCode }).toEqual({
      err: `--around needs the Flywheel SQLite event store for its position window; none found at ${resolveEventStoreDbFile(projectRoot)}`,
      out: "",
      exitCode: 1,
    })
  })
})

describe("events search --show-gaps", () => {
  function storeWithTimestamps(timestamps: readonly number[]): string {
    const projectRoot = temporaryDirectory("event-search-gaps-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectRoot))
    for (const [index, timestamp] of timestamps.entries()) {
      store.append({ aggregateId: "s", type: "a.note", version: index + 1, timestamp, actor: "test", sessionId: "s", payload: {} })
    }
    store.close()
    return projectRoot
  }

  test("--json carries the gap as gapMs on every row after the first", async () => {
    const { out } = await runCommand(["--show-gaps", "--json"], storeWithTimestamps([1000, 1040, 1100]))
    expect(out.split("\n").map((line) => JSON.parse(line).gapMs)).toEqual([undefined, 40, 60])
  })

  test("--latest prints the time back to the previous printed match, never a negative gap", async () => {
    const { out } = await runCommand(["--show-gaps", "--latest"], storeWithTimestamps([1000, 1040, 1100]))
    expect(out.split("\n").slice(1).map((line) => line.split(" ")[1])).toEqual(["store", "+60ms", "+40ms"])
  })
})
