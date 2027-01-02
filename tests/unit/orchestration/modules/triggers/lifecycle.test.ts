import { expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createWatches, type Assignment } from "../../../../../src/orchestration/modules/triggers/lifecycle.js"
import { triggerRetention } from "../../../../../src/orchestration/modules/triggers/facts.js"
import { createTriggerTool } from "../../../../../src/orchestration/modules/triggers/tool.js"
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { projectFolders } from "../../../../helpers/directories.js"

function project() {
  const store = createSqliteEventStore(":memory:")
  const assignments: Assignment[] = []
  const hints: (number | null)[] = []
  const notices: string[] = []
  const deps: Parameters<typeof createWatches>[0] = {
    reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
    admit: async () => true,
    notify: async (input) => { notices.push(input.type) },
    enabled: () => true, authorized: async () => true, now: () => 1000,
    report: async (at) => { hints.push(at) },
    received: async () => false,
    observePull: async () => { throw new Error("No pull expected") },
    deliver: async (input) => { assignments.push(input); return "accepted" },
  }
  return { deps, store, assignments, hints, notices, [Symbol.dispose]: () => store.close() }
}

test("restart catches one missed interval on its original cadence and delivers a one-shot only once", async () => {
  using p = project()
  const initial = createWatches(p.deps)
  await initial.register("a", "child", { kind: "timer", at: 2000, everySeconds: 60 }, "Review")
  await initial.register("b", "b", { kind: "timer", at: 3000, everySeconds: null }, "Report")
  expect(p.hints.at(-1)).toBe(2000)
  const restarted = createWatches({ ...p.deps, reader: asAsyncEventReadSurface(p.store), now: () => 125000 })
  await Promise.all([restarted.wake(), restarted.wake()])
  expect(p.assignments.map(({ ownerId, targetId, final }) => [ownerId, targetId, final])).toEqual([["a", "child", false], ["b", "b", true]])
  expect(p.assignments[0]?.text).toContain("1970-01-01T00:02:02.000Z")
  expect(p.hints.at(-1)).toBe(182000)
})

const pull = { kind: "pull", repo: "owner/project", number: 1, until: "green", requiredChecks: ["tests"] } as const

test.each([[null, "Once"], [60, "Every minute"], [86_400, "Every day"], [90, "Every 90 seconds"]] as const)("resuming before the first tick preserves the schedule (period %s)", async (everySeconds, rule) => {
  using p = project()
  let now = 1000
  const watches = createWatches({ ...p.deps, now: () => now })
  const id = await watches.register("owner", "owner", { kind: "timer", at: 2000, everySeconds }, "First")
  await watches.control({ id, action: "pause" })
  await watches.control({ id, action: "resume" })
  await watches.wake()
  expect((await watches.list())[0]?.rule).toBe(rule)
  expect(p.assignments).toHaveLength(0)
  now = 2000
  await watches.wake()
  expect(p.assignments).toHaveLength(1)
})

test("registration selects the current default once, honors explicit overrides and refuses foreign controls", async () => {
  using p = project()
  let until: "green" | "merged" = "green"
  const watches = createWatches(p.deps)
  const moduleRuntimes = composeModuleRuntimes([["triggers", { ...watches, defaultUntil: () => until }]])
  const tool = createTriggerTool(() => true)
  const call = (input: Parameters<typeof tool.execute>[0], sessionId = "root") => tool.execute(input, dispatchedToolContext({
    sessionId, artifactScopeId: sessionId, retrievalSessionId: sessionId, moduleRuntimes, executionCwd: "/project", userDataRoot: "/scratch/account", ...projectFolders("/project"),
  }))
  const request = { action: "pull", repo: "owner/project", number: 1, instructions: "Inspect", required_checks: ["tests"] }
  expect((await call({ ...request, repo: "not a repository" })).outcome).toBe("error")
  expect((await call(request)).outcome).toBe("ok")
  until = "merged"
  expect((await call(request)).outcome).toBe("ok")
  for (const change of [{ until: "merged" }, { instructions: "Other" }, { required_checks: [] }]) {
    const result = await call({ ...request, ...change })
    expect(result.outcome).toBe("error")
    expect(result.content).toContain((await watches.list())[0]!.id)
  }
  await call({ ...request, number: 2 })
  await call({ ...request, number: 3, until: "ready" })
  const rows = await watches.list()
  expect(rows.map((row) => row.rule)).toEqual(["Until green", "Until merged", "Until ready"])
  expect((await call({ action: "stop", id: rows[0]?.id }, "other")).outcome).toBe("error")
  expect(await watches.list()).toEqual(rows)
})

test.each(["pause", "stop", "edit"] as const)("%s fences an outstanding observation; resume or edit rechecks with current instructions", async (action) => {
  using p = project()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let polls = 0
  const watches = createWatches({ ...p.deps, observePull: async () => {
    polls++
    entered.resolve()
    await release.promise
    return { cursor: "head", events: { checks: "Checks failed" }, status: "Failed", final: false, nextAt: 61000 }
  } })
  const id = await watches.register("a", "child", pull, "Review")
  const wake = watches.wake()
  await entered.promise
  await watches.control({ id, action, instructions: "Inspect" })
  release.resolve()
  await wake
  expect(p.assignments).toHaveLength(0)
  if (action !== "edit") {
    await watches.wake()
    expect(polls).toBe(1)
    expect(p.hints.at(-1)).toBeNull()
    expect(await triggerRetention.protectedSessionIds(p.deps.reader)).toEqual([])
    if (action === "stop") return
    await watches.control({ id, action: "resume" })
  }
  expect(await triggerRetention.protectedSessionIds(p.deps.reader)).toEqual(["a", "child"])
  await watches.wake()
  expect(p.assignments).toHaveLength(1)
  expect(p.assignments[0]?.text).toContain(action === "edit" ? "Inspect" : "Review")
  await triggerRetention.retireSessions(p.deps.reader, p.deps.writer, ["child"])
  expect(await watches.list()).toEqual([])
})

test("a rejected deadline leaves no active permission, including on resume", async () => {
  using p = project()
  const watches = createWatches(p.deps)
  const refused = createWatches({ ...p.deps, report: async () => { throw new Error("Store full") } })
  await expect(refused.register("a", "a", pull, "Inspect")).rejects.toThrow("Store full")
  expect(await watches.list()).toEqual([])
  const id = await watches.register("a", "a", pull, "Inspect")
  await watches.control({ id, action: "pause" })
  await expect(refused.control({ id, action: "resume" })).rejects.toThrow("Store full")
  expect(await triggerRetention.protectedSessionIds(p.deps.reader)).toEqual([])
})

test("a busy target keeps one batch through restart and replaces stale evidence", async () => {
  using p = project()
  const batches: string[] = []
  let now = 1000
  const deps = { ...p.deps, now: () => now }
  deps.observePull = async (_, previous) => ({
    cursor: String(now), status: "Open", events: previous ? { head: "Head changed" } : { checks: "Checks failed" }, withdrawn: ["checks"], final: false, nextAt: now + 60_000,
  })
  deps.deliver = async (assignment) => {
    batches.push(assignment.batchId)
    return batches.length === 1 ? "busy" : p.deps.deliver(assignment)
  }
  const initial = createWatches(deps)
  await initial.register("a", "child", pull, "Review")
  await initial.wake()
  now += 60_000
  const reopened = createWatches({ ...deps, reader: asAsyncEventReadSurface(p.store) })
  await reopened.wake()
  expect(batches).toEqual([expect.any(String), batches[0]])
  expect(p.assignments).toHaveLength(1)
  expect(p.assignments[0]?.text).toContain("Head changed")
  expect(p.assignments[0]?.text).not.toContain("Checks failed")
})

test("a newer tick cannot be swallowed by a receipt left before settlement", async () => {
  using p = project()
  let now = 1000
  const deps = { ...p.deps, now: () => now }
  const first = createWatches({ ...deps, deliver: async (assignment) => {
    first.closeAdmission()
    return p.deps.deliver(assignment)
  } })
  await first.register("a", "a", { kind: "timer", at: now, everySeconds: 60 }, "Review")
  await first.wake()
  now += 60_000
  const restarted = createWatches({ ...deps, reader: asAsyncEventReadSurface(p.store), received: async () => true })
  await restarted.wake()
  expect(p.assignments).toHaveLength(2)
  expect(p.assignments[1]?.batchId).not.toBe(p.assignments[0]?.batchId)
})

test("failed admission backs off, pauses on the third failure and retries the same pending batch on resume", async () => {
  using p = project()
  let now = 1000
  const watches = createWatches({ ...p.deps, now: () => now, deliver: async (assignment) => {
    p.assignments.push(assignment)
    return p.assignments.length <= 3 ? "failed" : "accepted"
  } })
  const id = await watches.register("a", "a", { kind: "timer", at: now, everySeconds: null }, "Inspect")
  for (let i = 0; i < 4; i++) {
    await watches.wake()
    now += 60_000
  }
  expect(p.assignments).toHaveLength(3)
  expect(p.notices).toEqual(["raise"])
  expect(p.hints.at(-1)).toBeNull()
  await watches.control({ id, action: "resume" })
  await watches.wake()
  expect(p.assignments).toHaveLength(4)
  expect(p.notices).toEqual(["raise", "resolve"])
  expect(new Set(p.assignments.map((a) => a.batchId)).size).toBe(1)
  expect(await watches.list()).toEqual([])
})

test("unchanged busy ticks write only the new retry deadline", async () => {
  using p = project()
  let now = 1000
  const watches = createWatches({ ...p.deps, now: () => now, deliver: async () => "busy" })
  await watches.register("a", "a", { kind: "timer", at: now, everySeconds: null }, "Review")
  await watches.wake()
  const writes = () => p.store.read({ aggregateId: "project:triggers" }).length
  const before = writes()
  for (let i = 0; i < 5; i++) {
    now += 60_000
    await watches.wake()
  }
  expect(writes() - before).toBe(5)
  expect(p.hints.at(-1)).toBe(now + 60_000)
})

test("use-time refusals prevent reads and dispatch without losing a batch", async () => {
  using p = project()
  let allowed = false
  let polls = 0
  const watches = createWatches({
    ...p.deps, admit: async () => allowed,
    observePull: async () => {
      polls++
      if (polls === 1) allowed = false
      return { cursor: "c", status: "Checking", events: polls === 1 ? { head: "Head changed" } : {}, nextAt: 61000, final: false }
    },
  })
  await watches.register("a", "a", pull, "Review")
  await watches.wake()
  expect(polls).toBe(0)
  allowed = true
  await watches.wake()
  expect(p.assignments).toHaveLength(0)
  allowed = true
  await watches.wake()
  expect(p.assignments).toHaveLength(1)
})

test("the tool text names the pull request skill only where it is offered, and its own pull requests only with a shell", () => {
  const text = (...held: string[]) => createTriggerTool((term) => held.includes(term)).description
  expect(text("bash", "skill:pr-shepherd")).toContain("When you open a pull request, watch it with the `pr-shepherd` skill without being asked")
  expect(text("bash")).toContain("When you open a pull request, watch it without being asked")
  expect(text("skill:pr-shepherd")).toStartWith("Create or manage a durable watch only at the person's direction.")
})
