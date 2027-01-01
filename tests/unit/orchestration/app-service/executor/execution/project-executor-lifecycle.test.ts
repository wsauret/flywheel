import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createCommandKeeper } from "../../../../../../src/orchestration/app-service/runtime/command-keeper.js"
import { composeExecutorCommandHandover } from "../../../../../../src/orchestration/app-service/executor/execution/executor-command-handover.js"
import { createMutationAdmission } from "../../../../../../src/orchestration/app-service/mutations/mutation-admission.js"
import { serveProjectExecutorLifecycle } from "../../../../../../src/orchestration/app-service/executor/execution/project-executor-lifecycle.js"
import { projectExecutorReattachDelayMs } from "../../../../../../src/orchestration/app-service/executor/project-executor-protocol.js"
import { createReplacementReport, type ReplacementBlocker } from "../../../../../../src/orchestration/app-service/executor/replacement-blockers.js"
import { makeMockOwnedProcess } from "../../../agent-runtime/tools/bash/_bash-fixtures.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { freshProcessorClaims } from "../../../../../helpers/processor-claims.js"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

type ProjectExecutorLifecycleHandlers = Parameters<typeof serveProjectExecutorLifecycle>[0]["handlers"]
type ExecutorProcessor = Parameters<typeof serveProjectExecutorLifecycle>[0]["processor"]

/** An executor that has launched no shell container. */
const NO_CONTAINERS: ExecutorProcessor = { claims: () => [], onClaimsChanged: () => () => {}, applyTurns: () => {}, accountDetached: () => {} }

/** The executor's end of the lifecycle channel, with the account's side as a list. */
function lifecycleFixture(handlers: Partial<ProjectExecutorLifecycleHandlers> = {}, processor: ExecutorProcessor = NO_CONTAINERS) {
  const sent: unknown[] = []
  const ended: string[] = []
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a message over the executor internal process channel
  let deliver: ((value: unknown) => void | Promise<void>) | undefined
  const detached = new Set<(reason: Error) => void>()
  const reattached = new Set<() => void>()
  const served = serveProjectExecutorLifecycle({
    lifecycle: {
      async send(message) { sent.push(message) },
      onClose: () => () => {},
      onMessage(handler) { deliver = handler; return () => { deliver = undefined } },
      onDetach(handler) { detached.add(handler); return () => { detached.delete(handler) } },
      onReattach(handler) { reattached.add(handler); return () => { reattached.delete(handler) } },
    },
    processor,
    handlers: {
      start: async () => {},
      stop: async () => {},
      runtime: () => undefined,
      adoptLoginShellPath: () => {},
      ...handlers,
    },
    log: { warn() {} },
    async end(reason) { ended.push(reason) },
  })
  return {
    sent, ended,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a message over the executor internal process channel
    command: async (value: unknown) => { await deliver?.(value) },
    /** The runtime reports, unasked, that its blockers changed. */
    reportBlockers: () => served.reportBlockers(),
    recordCapacityWake: served.recordCapacityWake,
    /** The transport of the lifecycle channel is lost. */
    detach: () => { for (const handler of detached) handler(new Error("socket reset")) },
    /** A new transport carries the lifecycle channel again. */
    reattach: () => { for (const handler of reattached) handler() },
  }
}

describe("executor lifecycle commands", () => {
  test("a command that fails answers its own failure and the generation keeps serving", async () => {
    const runtime = {
      startChatDefault() { throw new Error("model catalog unreadable") },
      blockers: async () => { throw new Error("session table busy") },
      setReplacement() {},
      continueSavedWork: async () => { throw new Error("saved work unreadable") },
    }
    const executor = lifecycleFixture({ runtime: () => runtime })
    await executor.command({ kind: "blockers", id: 4 })
    await executor.command({ kind: "start_chat_default" })
    await executor.command({ kind: "not-a-command" })
    await executor.command({ kind: "continue_saved_work", id: 5 })
    await Bun.sleep(0)
    expect(executor.sent).toEqual([
      { kind: "command_failed", command: "blockers", id: 4, reason: "session table busy" },
      { kind: "command_failed", command: "start_chat_default", reason: "model catalog unreadable" },
      { kind: "command_failed", reason: "project executor lifecycle command is invalid" },
      { kind: "command_failed", command: "continue_saved_work", id: 5, reason: "saved work unreadable" },
    ])
    expect(executor.ended).toEqual([])
  })

  test("blockers lists leave in the order they were computed, unasked reports and answers alike", async () => {
    // The account keeps the last list to arrive as the latest one, so a list
    // computed earlier must never arrive after one computed later. Each
    // computation reads the blockers when it begins and finishes when the
    // test releases it, the newest first.
    const shell = { projectRoot: "/project", projectLabel: "project", sessionId: "s-1", reason: "shell" as const }
    let current: ReplacementBlocker[] = []
    const computing: (() => void)[] = []
    const runtime = {
      startChatDefault() {},
      blockers: () => {
        const read = current
        return new Promise<ReplacementBlocker[]>((resolve) => { computing.push(() => resolve(read)) })
      },
      setReplacement() {},
      continueSavedWork: async () => ({ pending: 0, at: null, next: null }),
    }
    const executor = lifecycleFixture({ runtime: () => runtime })
    executor.reportBlockers()
    await Bun.sleep(1)
    current = [shell]
    const answered = executor.command({ kind: "blockers", id: 7 })
    for (let round = 0; round < 2; round++) {
      await Bun.sleep(1)
      computing.pop()?.()
    }
    await answered
    await Bun.sleep(1)
    expect(executor.sent).toEqual([
      { kind: "blockers", blockers: [] },
      { kind: "blockers", id: 7, blockers: [shell] },
    ])
  })

  test.each(["requested", "draining"] as const)("command handover at stop follows the replacement frame (%s)", async (kind) => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("executor-lifecycle-"))))
    const reader = asAsyncEventReadSurface(store)
    const writer = asAsyncEventWriter(store)
    const keeper = createCommandKeeper({ reader, writer, manager: { subscribe: () => () => {} } })
    const handover = composeExecutorCommandHandover({
      reader, projectionReader: reader, writer, launcher: { adoptOwned: async () => { throw new Error("nothing is adopted") }, spawnOwned: async () => { throw new Error("nothing is launched") } },
      userDataRoot: "/home/a/.flywheel", stateDir: projectStateDir("/scratch/project"), keeper,
    })
    const report = createReplacementReport({
      projectRoot: "/work/app", projectLabel: undefined, listActive: async () => ({ sessions: [], errors: [] }), listForIds: async () => ({ sessions: [], errors: [] }), runningChildren: () => [], runningWorkflows: () => [], keptSessions: () => [],
      sessionStore: { allIds: () => [], get: () => undefined },
      client: { query: async () => { throw new Error("no blockers are read") }, admission: createMutationAdmission() },
      continuing: () => false, onDraining: handover.replacementBegan,
    })
    const runtime = {
      startChatDefault() {},
      blockers: async () => [],
      setReplacement: report.set,
      continueSavedWork: async () => ({ pending: 0, at: null, next: null }),
    }
    const executor = lifecycleFixture({ runtime: () => runtime })
    try {
      await executor.command({ kind: "replacement", state: kind === "requested" ? { kind, blockers: [] } : { kind } })
      expect(handover.authority.handsOver()).toBe(false)
      expect(handover.beginStop()).toBe(kind === "draining")
      expect(handover.authority.handsOver()).toBe(kind === "draining")
    } finally {
      report.stop()
      await keeper.close()
      store.close()
    }
  })

  test("a second start is refused as a command and the started generation keeps serving", async () => {
    let starts = 0
    const executor = lifecycleFixture({ start: async () => { starts += 1 } })
    await executor.command({ kind: "start", chatDefault: { kind: "pending" } })
    await executor.command({ kind: "start", chatDefault: { kind: "pending" } })
    expect(starts).toBe(1)
    expect(executor.sent).toEqual([{ kind: "command_failed", command: "start", reason: "project executor was already started" }])
    expect(executor.ended).toEqual([])
  })

  test("the account's login shell PATH is adopted before and after the start", async () => {
    const adopted: string[] = []
    const executor = lifecycleFixture({ adoptLoginShellPath: (path) => { adopted.push(path) } })
    await executor.command({ kind: "login_shell_path", path: "/opt/homebrew/bin:/usr/bin" })
    await executor.command({ kind: "start", chatDefault: { kind: "pending" } })
    await executor.command({ kind: "login_shell_path", path: "/usr/local/bin:/usr/bin" })
    expect(adopted).toEqual(["/opt/homebrew/bin:/usr/bin", "/usr/local/bin:/usr/bin"])
    expect(executor.sent).toEqual([])
  })

  test("only a failed start ends the generation, because nothing serves until a start succeeds", async () => {
    const executor = lifecycleFixture({ start: async () => { throw new Error("composition failed") } })
    await executor.command({ kind: "start", chatDefault: { kind: "pending" } })
    expect(executor.sent).toEqual([{ kind: "failed", reason: "composition failed" }])
    expect(executor.ended).toEqual(["project executor start failed"])
  })
})

describe("executor processor admission messages", () => {
  test.each([null, { bytes: 80, limitBytes: 100, combinedBytes: 120 }])("an ambiguous exit waits for the account decision across reattach: %p", async (memoryStop) => {
    const claims = await freshProcessorClaims()
    const executor = lifecycleFixture({}, claims)
    const token = `owned:${crypto.randomUUID()}`
    const status = { code: null, signal: "SIGKILL", statusOf: "payload", ownership: "surrendered" } as const
    const exit = Promise.withResolvers<typeof status>()
    const owned = claims.claim(makeMockOwnedProcess({ token, pid: 41, exited: exit.promise }), { order: 10, exempt: true })
    await Bun.sleep(0)
    exit.resolve(status)
    await Bun.sleep(0)
    const request = { kind: "processor_claims", claims: [{ token, pid: 41, order: 10, exempt: true, settling: true }] }
    expect(executor.sent.at(-1)).toEqual(request)
    await executor.command({ kind: "processor_turns", turns: [] })
    executor.detach()
    executor.reattach()
    await Bun.sleep(0)
    expect(executor.sent.at(-1)).toEqual(request)
    await executor.command({ kind: "processor_turns", turns: [{ token, held: false, heldMs: 0, memoryStop }] })
    expect(await owned.exited).toEqual(memoryStop ? { ...status, memoryStop } : status)
    expect(claims.claims()).toEqual([])
  })

  test("the whole claimed set is sent at each change and again at each reattach, and the account's word on which take turns, and its absence during a detach, reach the claims", async () => {
    const claims = await freshProcessorClaims()
    const executor = lifecycleFixture({}, claims)
    const exit = Promise.withResolvers<{ code: number; signal: null; statusOf: "payload"; ownership: "surrendered" }>()
    claims.claim(makeMockOwnedProcess({ token: "owned:a", pid: 41, exited: exit.promise }), { order: 10, exempt: true, sessionId: "s-1", toolUseId: "toolu_a" })
    claims.claim(makeMockOwnedProcess({ token: "owned:b", pid: 42, exited: new Promise(() => {}) }), { order: 20, exempt: false, sessionId: "s-1", toolUseId: "toolu_b" })
    await Bun.sleep(0)
    // Changes that arrive while a set waits to be sent join that set.
    expect(executor.sent).toEqual([{ kind: "processor_claims", claims: [
      { token: "owned:a", pid: 41, order: 10, exempt: true },
      { token: "owned:b", pid: 42, order: 20, exempt: false },
    ] }])
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
    await Bun.sleep(0)
    executor.detach()
    // Whether b runs or is held is unknown until the account answers the report of the reattach.
    let heard = false
    void claims.heldTime("owned:b").hold()?.then(() => { heard = true })
    executor.reattach()
    await Bun.sleep(0)
    expect(claims.heldTime("owned:b").hold()).toBeDefined()
    expect(heard).toBe(false)
    const onlyB = { kind: "processor_claims", claims: [{ token: "owned:b", pid: 42, order: 20, exempt: false }] }
    expect(executor.sent.slice(1)).toEqual([onlyB, onlyB])

    await executor.command({ kind: "processor_turns", turns: [{ token: "owned:b", others: 3, held: false, heldMs: 2_000 }] })
    expect(heard).toBe(true)
    expect(claims.heldTime("owned:b").hold()).toBeUndefined()
    expect(claims.heldTime("owned:b").heldMs()).toBe(2_000)
    expect(claims.heldToolCallIds("s-1")).toEqual(["toolu_b"])
    expect(claims.heldTime("owned:b").others()).toBe(3)
    expect(executor.sent).toHaveLength(3)
  })
})

describe("executor capacity wake reports", () => {
  test("a wake time whose answer a lost transport carried is sent again at the reattach, in order, and settles with the answer", async () => {
    const executor = lifecycleFixture()
    const wakes = () => executor.sent.filter((frame) => typeof frame === "object" && frame !== null && "kind" in frame && frame.kind === "capacity_wake")
    let settled = 0
    const first = executor.recordCapacityWake(1_000).then(() => { settled += 1 })
    const second = executor.recordCapacityWake(null, "probe").then(() => { settled += 1 })
    await Bun.sleep(0)
    // Neither answer arrives on the transport that carried the times.
    executor.reattach()
    await Bun.sleep(0)
    expect(wakes()).toEqual([
      { kind: "capacity_wake", id: 1, at: 1_000 },
      { kind: "capacity_wake", id: 2, at: null, source: "probe" },
      { kind: "capacity_wake", id: 1, at: 1_000 },
      { kind: "capacity_wake", id: 2, at: null, source: "probe" },
    ])
    await executor.command({ kind: "capacity_wake_recorded", id: 1 })
    await executor.command({ kind: "capacity_wake_recorded", id: 2 })
    await Promise.all([first, second])
    expect(settled).toBe(2)
    // An answered time is not sent again.
    executor.reattach()
    await Bun.sleep(0)
    expect(wakes()).toHaveLength(4)
  })
})

describe("executor channel reattach walk", () => {
  test("retries immediately, then doubles the wait up to eight seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 40].map(projectExecutorReattachDelayMs)).toEqual([0, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000])
  })
})
