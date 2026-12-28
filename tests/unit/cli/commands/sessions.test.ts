import { expect, mock, test } from "bun:test"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { runSessionsList } from "../../../../src/cli/commands/sessions.js"
import { rootCliAction } from "../../../../src/cli/root-args.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { AccountAttachFailedError } from "../../../../src/protocol/runtime/app-service-types.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { runtimeQuery, type QueryAnswers } from "../../../helpers/runtime-dispatch.js"
import { statusView } from "../../../helpers/runtime-views.js"
import { catalogRow, snapshotResult } from "../../../helpers/session-catalog.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

test("sessions list uses the same project selection as opening a chat", async () => {
  expect(await rootCliAction(["sessions", "list", "--project-root", "/work", "--json"]))
    .toEqual({ kind: "run", args: ["sessions", "list", "--json"], projectRootOption: "/work" })
})

function listing(answers?: QueryAnswers) {
  const options = { ...testDirectories(temporary("fw-list-")), allowPersistentProcesses: false }
  if (answers) {
    const db = resolveEventStoreDbFile(projectStateDir(options.projectRoot))
    mkdirSync(dirname(db))
    writeFileSync(db, "")
  }
  const dispose = mock(async () => {})
  const connect = mock(async () => ({ client: { query: runtimeQuery(answers ?? {}) }, dispose }))
  const run = async (...args: string[]) => {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runSessionsList(args, options, {
      connect, log: (line) => stdout.push(line), error: (line) => stderr.push(line),
    })
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") }
  }
  return { run, connect, dispose, options }
}

test("reports an empty project without initializing or attaching", async () => {
  const { run, options, connect } = listing()
  expect(await run()).toEqual({ code: 0, stdout: "No sessions in this project.", stderr: "" })
  expect(await run("--json")).toEqual({ code: 0, stdout: "[]", stderr: "" })
  expect(connect).not.toHaveBeenCalled()
  expect(readdirSync(options.projectRoot)).toEqual([])
})

test("rejects unexpected arguments before connecting", async () => {
  const { run, connect } = listing({})
  expect(await run("--json", "--unknown")).toEqual({ code: 2, stdout: "", stderr: expect.stringContaining("--unknown") })
  expect(connect).not.toHaveBeenCalled()
})

test("groups open and closed chats in one read of active statuses, preserving rows on catalog errors", async () => {
  const closed = { ...catalogRow("aaaaaaaaaaaa", "Closed"), lifecycleState: "inactive" as const }
  const working = catalogRow("bbbbbbbbbbbb", "Build")
  const waiting = catalogRow("cccccccccccc", "Question")
  const batches: (readonly string[])[] = []
  const { run, dispose } = listing({
    snapshot: () => ({
      ...snapshotResult([closed, working, waiting], 1),
      errors: [{ sessionId: "dddddddddddd", scope: "metadata", reason: "Unreadable" }],
    }),
    waitingSessionsSnapshot: () => ({ snapshotPosition: 1, sessions: [{ sessionId: waiting.id, openedAt: 7 }] }),
    unreadChatsSnapshot: () => ({ snapshotPosition: 1, unread: [], stopped: [], turns: { [working.id]: 5000 } }),
    statusSnapshot: ({ sessionIds }) => {
      batches.push(sessionIds)
      return { snapshotPosition: 1, views: [
        { sessionId: working.id, view: { ...statusView(), waitingOnBackgroundWork: true } },
        { sessionId: waiting.id, view: null },
      ] }
    },
  })
  const result = await run("--json")
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("dddddddddddd")
  expect(JSON.parse(result.stdout)).toEqual([
    { id: waiting.id, title: "Question", group: "Needs you", lastActiveAt: waiting.lastUpdated },
    { id: working.id, title: "Build", group: "Working", lastActiveAt: "1970-01-01T00:00:05.000Z" },
    { id: closed.id, title: "Closed", group: "Recent", lastActiveAt: closed.lastUpdated },
  ])
  expect(batches).toEqual([[working.id, waiting.id]])
  expect(dispose).toHaveBeenCalledTimes(1)
})

test("keeps IDs available when a busy runtime cannot report live status", async () => {
  const chat = catalogRow("face00000001", "Long job")
  const { run } = listing({
    snapshot: () => snapshotResult([chat], 1),
    waitingSessionsSnapshot: () => ({ snapshotPosition: 1, sessions: [] }),
    unreadChatsSnapshot: () => ({ snapshotPosition: 1, unread: [], stopped: [], turns: {} }),
    statusSnapshot: () => { throw new Error("Runtime busy") },
  })
  const result = await run("--json")
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("Runtime busy")
  expect(JSON.parse(result.stdout)).toEqual([{ id: chat.id, title: chat.title, group: null, lastActiveAt: chat.lastUpdated }])
})

test("prints a safe single line with the full ID first", async () => {
  const row = catalogRow("abcdef123456", "Test\n\u001b[31mcolors\u001b[0m")
  const undated = { ...catalogRow("0123456789ab", "Older chat"), lifecycleState: "inactive" as const, lastUpdated: "unknown" }
  const { run } = listing({
    snapshot: () => snapshotResult([row, undated], 1),
    waitingSessionsSnapshot: () => ({ snapshotPosition: 1, sessions: [] }),
    unreadChatsSnapshot: () => ({ snapshotPosition: 1, unread: [], stopped: [], turns: {} }),
    statusSnapshot: () => ({ snapshotPosition: 1, views: [{ sessionId: row.id, view: null }] }),
  })
  const result = await run()
  expect(result.code).toBe(0)
  const lines = result.stdout.split("\n")
  expect(lines).toHaveLength(3)
  expect(lines[0]).toMatch(/^ID +Group +Last active \(UTC\) +Title$/)
  expect(lines).toContainEqual(expect.stringMatching(/^abcdef123456 +Recent +\d{4}-\d\d-\d\d \d\d:\d\d:\d\d +Test colors$/))
  expect(lines).toContainEqual(expect.stringMatching(/^0123456789ab +Recent +unknown +Older chat$/))
  expect(JSON.parse((await run("--json")).stdout)).toContainEqual(expect.objectContaining({ id: undated.id, lastActiveAt: null }))
})

test.each([
  { refusal: { kind: "open-on-another-system", since: Date.now() - 12.5 * 60_000, running: false }, words: "Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project 12 minutes ago. Close it there, then open the project again. If it was killed, open the project in a terminal, which can confirm that it ended." },
  { refusal: { kind: "open-on-another-system", since: Date.now() - 12.5 * 60_000, running: true }, words: "Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open. It opened the project 12 minutes ago. Close it there, then open the project again." },
  { refusal: { kind: "state-from-newer-release", stateEpoch: 99, readableEpoch: 2 }, words: "Flywheel cannot open this project: a newer Flywheel release saved its state (state version 99; this release reads version 2). Update Flywheel with `flywheel update`, then open the project again." },
] as const)("says why the project was refused ($refusal)", async ({ refusal, words }) => {
  // The transport wraps the refusal in its own error, which says only that an open failed.
  const { run } = listing({ snapshot: () => { throw new RuntimeLaneLost(new Error("An error occurred during Open", { cause: new AccountAttachFailedError("refused", refusal) })) } })
  expect(await run()).toEqual({ code: 1, stdout: "", stderr: `Could not list sessions: ${words}` })
})

test("reports a failed read only on stderr and releases the client", async () => {
  const { run, dispose } = listing({ snapshot: () => { throw new Error("Project unavailable") } })
  expect(await run("--json")).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("Project unavailable") })
  expect(dispose).toHaveBeenCalledTimes(1)
})
