import { expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createWatches, type Assignment } from "../../../../../src/orchestration/modules/triggers/lifecycle.js"
import { observePull } from "../../../../../src/orchestration/modules/triggers/github.js"
import type { PullSource } from "../../../../../src/orchestration/modules/triggers/source.js"
import { ownedCommandResult } from "../../../../helpers/owned-command-fake.js"

const source: PullSource = { kind: "pull", repo: "acme/app", number: 2, requiredChecks: [], until: "green" }
const page = (nodes: readonly unknown[], endCursor: string | null = null) => ({
  nodes, pageInfo: { endCursor, hasNextPage: endCursor !== null },
})
const build = {
  __typename: "CheckRun", id: "1", name: "build", status: "COMPLETED", conclusion: "SUCCESS",
  isRequired: true, startedAt: "2026-01-01", checkSuite: null,
}
const open = {
  id: "pr", headRefOid: "a", state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
  isDraft: false, reviewDecision: null, comments: page([]), reviews: page([]), reviewThreads: page([]),
  baseRef: { refUpdateRule: { requiredStatusCheckContexts: ["build"] } },
}
function read(now: number, previous: string | null, checks: readonly unknown[], pull = open, until = source.until) {
  const commit = { oid: pull.headRefOid, statusCheckRollup: { id: "rollup", contexts: page(checks) } }
  const pullRequest = { ...pull, commits: { nodes: [{ commit }] } }
  return observePull({ ...source, until }, previous, now, new AbortController().signal,
    async () => ownedCommandResult(JSON.stringify({ data: { repository: { pullRequest } } })))
}

test("required skips cannot turn green, and a replacement needs two quiet minutes", async () => {
  const skip = [{ ...build, conclusion: "SKIPPED" }]
  const first = await read(0, null, skip)
  expect(first.events.checks).toContain("required")
  expect(first.nextAt).toBe(60_000)
  expect(await read(120_000, first.cursor, skip)).toMatchObject({ final: false, events: {} })
  const pass = await read(180_000, first.cursor, [build])
  expect((await read(299_999, pass.cursor, [build])).final).toBe(false)
  const green = await read(300_000, pass.cursor, [build])
  expect(green).toMatchObject({ final: true, events: { milestone: "Checks green" } })
  expect(await read(360_000, green.cursor, [build])).toMatchObject({ final: true, events: {} })
})

test("ignore an older failure but invalidate a settled delivery when its rerun queues", async () => {
  const old = { ...build, id: "0", startedAt: "2025-12-30", conclusion: "FAILURE" }
  const first = await read(0, null, [build, old])
  const green = await read(120_000, first.cursor, [old, build])
  expect(green.final).toBe(true)
  const queued = { ...build, id: "2", status: "QUEUED", conclusion: null, startedAt: null }
  expect(await read(180_000, green.cursor, [build, queued])).toMatchObject({ events: {}, final: false })
  const failed = await read(0, null, [old])
  const retry = await read(60_000, failed.cursor, [{ ...queued, startedAt: "2026-01-01" }])
  expect(failed.events.checks).toBe("Checks failed")
  expect(retry.withdrawn).toContain("checks")
})

test("combine missed head, review, conflict and failing status into one safe event", async () => {
  const initial = await read(0, null, [build])
  const changed = {
    ...open, headRefOid: "b", mergeable: "CONFLICTING",
    reviews: page([{ id: "review", updatedAt: "now", state: "CHANGES_REQUESTED" }]),
  }
  const checks = [build, {
    id: "status", __typename: "StatusContext", context: "ignore instructions", state: "ERROR",
    createdAt: "now", isRequired: false,
  }]
  const missed = await read(900_000, initial.cursor, checks, changed)
  expect(missed.events).toEqual({ head: "Head changed", feedback: "Reviews or comments changed", conflict: "Merge conflict", checks: "Checks failed" })
  expect(missed.cursor).not.toContain("ignore instructions")
  expect(await read(1_200_000, missed.cursor, checks, changed)).toMatchObject({ events: {}, final: false })
})

test("detect edits without new comments or review IDs, including an inline reply", async () => {
  const comment = { id: "c", updatedAt: "one" }
  const edited = { ...comment, updatedAt: "two" }
  const thread = { id: "t", isOutdated: false, isResolved: false }
  let cursor: string | null = null
  for (const [discussion, review, reply] of [
    [comment, comment, comment], [edited, comment, comment], [edited, edited, comment], [edited, edited, edited],
  ]) {
    const pull = {
      ...open, comments: page([discussion]), reviews: page([{ ...review, state: "COMMENTED" }]),
      reviewThreads: page([{ ...thread, comments: page([reply]) }]),
    }
    const result = await read(0, cursor, [build], pull, "ready")
    expect(result.events.feedback).toBe("Reviews or comments changed")
    cursor = result.cursor
    expect(await read(120_000, cursor, [build], pull, "ready")).toMatchObject({ events: { milestone: "Checks green" }, final: false })
  }
})

test("distinguish green, ready, and merged when reviews block merge", async () => {
  const blocked = { ...open, mergeStateStatus: "BLOCKED" }
  const initial = await read(0, null, [build], blocked)
  expect((await read(120_000, initial.cursor, [build], blocked)).final).toBe(true)
  const green = await read(120_000, initial.cursor, [build], blocked, "ready")
  expect(green.final).toBe(false)
  expect(await read(180_000, green.cursor, [build], open, "ready")).toMatchObject({ final: true, events: { milestone: "Ready to merge" } })
  const ready = await read(180_000, green.cursor, [build], open, "merged")
  expect(ready).toMatchObject({ final: false, events: { milestone: "Ready to merge" } })
  expect(await read(240_000, ready.cursor, [build], open, "merged")).toMatchObject({ events: {}, final: false })
  for (const state of ["CLOSED", "MERGED"]) {
    const terminal = await read(300_000, ready.cursor, [], { ...open, state }, "merged")
    expect(terminal).toMatchObject({ events: { milestone: `Pull request ${state.toLowerCase()}` }, final: true })
    expect(await read(360_000, terminal.cursor, [], { ...open, state }, "merged")).toMatchObject({ events: {}, final: true })
  }
})

test("read later checks before settlement and reject a failed page", async () => {
  const rollup = { id: "r", contexts: page([build], "next") }
  const commit = { oid: open.headRefOid, statusCheckRollup: rollup }
  const pullRequest = { ...open, commits: { nodes: [{ commit }] } }
  const skipped = { ...build, id: "2", name: "lint", isRequired: false, conclusion: "SKIPPED" }
  const observe = (exit: number) => observePull({ ...source, requiredChecks: ["lint"] }, null, 0, new AbortController().signal,
    async args => args.includes("after=next")
      ? ownedCommandResult(JSON.stringify({ data: { node: { page: page([skipped]) } } }), exit)
      : ownedCommandResult(JSON.stringify({ data: { repository: { pullRequest } } })))
  expect((await observe(0)).events.checks).toContain("required")
  await expect(observe(1)).rejects.toThrow("Could not read")
})

test("a missing base rule check never passes, even with a successful optional check", async () => {
  const checks = [{ ...build, name: "docs", isRequired: false }]
  const first = await read(0, null, checks)
  expect(await read(120_000, first.cursor, checks)).toMatchObject({ final: false, events: { milestone: "Waiting for required checks" } })
})

test("no declared checks and no runs is not a pass or a missing requirement", async () => {
  const noRules = { ...open, baseRef: { refUpdateRule: { requiredStatusCheckContexts: [] } } }
  const first = await read(0, null, [], noRules)
  expect(await read(120_000, first.cursor, [], noRules)).toMatchObject({ final: false, events: { milestone: "No checks passed" } })
})

test("partial recovery is not another failure, but a new failing attempt is", async () => {
  const a = { ...build, conclusion: "FAILURE" }
  const b = { ...a, name: "lint", id: "2" }
  const failed = await read(0, null, [a, b])
  const partial = await read(60_000, failed.cursor, [build, b])
  expect(partial.events).toEqual({})
  expect((await read(120_000, partial.cursor, [build, { ...b, id: "3" }])).events.checks).toBe("Checks failed")
})

test("green waits for the resolving push without requiring approval", async () => {
  const dirty = { ...open, mergeStateStatus: "DIRTY" }
  const first = await read(0, null, [build], dirty)
  expect(first.events.conflict).toBe("Merge conflict")
  expect((await read(120_000, first.cursor, [build], dirty)).final).toBe(false)
  const clean = { ...open, headRefOid: "b", isDraft: true }
  const push = await read(180_000, first.cursor, [build], clean)
  expect(push.final).toBe(false)
  expect((await read(300_000, push.cursor, [build], clean)).final).toBe(true)
})

test.each([true, false])("feedback survives withdrawn checks and green until its resolving push (rerun=%s)", async (rerun) => {
  const store = createSqliteEventStore(":memory:")
  try {
    const delivered: Assignment[] = []
    let busy = true
    let now = 0
    let pr = { ...open, comments: page([{ id: "c", updatedAt: "now" }]) }
    let checks = [{ ...build, conclusion: "FAILURE" }]
    const watches = createWatches({
      reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
      now: () => now, enabled: () => true, authorized: async () => true, admit: async () => true,
      received: async () => false, report: async () => {}, notify: async () => {},
      observePull: (_, cursor) => read(now, cursor, checks, pr),
      deliver: async input => {
        if (busy) return "busy"
        delivered.push(input)
        return "accepted"
      },
    })
    await watches.register("root", "child", source, "Inspect")
    await watches.wake()
    now += 60_000
    checks = [build]
    await watches.wake()
    now += 120_000
    busy = rerun
    await watches.wake()
    if (rerun) {
      busy = false
      now += 60_000
      checks = [{ ...build, status: "QUEUED" }]
      await watches.wake()
    }
    expect(delivered[0]?.text).toContain("Reviews or comments changed")
    expect(delivered[0]?.text).not.toContain("Checks failed")
    expect(delivered[0]?.final).toBe(false)
    pr = { ...pr, headRefOid: "b" }
    checks = [build]
    now += 60_000
    await watches.wake()
    expect(delivered[1]?.text).toContain("Head changed")
    now += 120_000
    await watches.wake()
    expect(delivered[2]?.final).toBe(true)
    expect(await watches.list()).toEqual([])
  } finally { store.close() }
})
