import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { runEventSearch } from "../../../../src/cli/events/event-search"
import { MAX_TIMEOUT_SECONDS } from "../../../../src/cli/events/event-search-args"
import * as hardExitClock from "../../../../src/infra/process/workers/hard-exit-clock"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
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
})

describe("events search error output", () => {
  test("an argument error prints the message and the usage", async () => {
    const { err } = await runCommand(["--limit", "1e0"])
    expect(err).toStartWith("--limit requires a non-negative integer\n\nUsage:")
    expect(process.exitCode).toBe(1)
  })

  test("a runtime error prints only its message", async () => {
    const { err } = await runCommand(["--session", "no-session", "--reconstruct", "no-request"])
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
