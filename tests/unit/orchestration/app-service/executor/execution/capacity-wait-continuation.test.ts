import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { EventStoreWriterService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { capacityContinuer } from "../../../../../../src/orchestration/app-service/executor/execution/capacity-wait-continuation.js"
import { capacityWaitAuthority, registerCapacityWaits } from "../../../../../../src/orchestration/session/control/capacity-wait.js"
import { authorizePlannedSessionContinuation, readPlannedSessionContinuationAsync, type PlannedContinuationTarget } from "../../../../../../src/orchestration/session/control/planned-session-continuation.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, resumeDispatch, type SupervisorTestContext } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

/** A continue time that has come. */
const AT = Date.parse("2026-10-28T02:00:00.000Z")

/** The sessions of a fixture project by id, as the continuation reads them. */
function sessions(rows: ReadonlyMap<string, { readonly kind: "chat" } | { readonly kind: "workflow-agent"; readonly workflowId: string } | { readonly kind: "subagent"; readonly parent: string }>) {
  return {
    read: async (id: string) => {
      const row = rows.get(id)
      if (!row) return null
      if (row.kind === "workflow-agent") return { kind: row.kind, conversationId: `${id}-conversation`, workflowMembership: { workflowId: row.workflowId } }
      if (row.kind === "subagent") return { kind: row.kind, launchedFrom: { parentSessionId: row.parent } }
      return row
    },
  }
}

describe("capacity waits", () => {
  let ctx: SupervisorTestContext
  beforeEach(() => { ctx = createSupervisorTestContext() })
  afterEach(async () => { await disposeSupervisorTestContext(ctx) })

  const reader = () => asAsyncEventReadSurface(ctx.store)
  const writer = () => ctx.runtime.runSync(EventStoreWriterService)
  const row = (sessionId: string) => readPlannedSessionContinuationAsync(reader(), sessionId)
  const owe = (target: PlannedContinuationTarget, extra: { readonly runId?: string; readonly continuesAt?: number } = {}) =>
    authorizePlannedSessionContinuation({ reader: reader(), writer: writer(), continuation: { target, continuesAt: AT, ...extra } })

  test("tell the account the earliest owed time before the row is written, write no row when the account refuses it, and leave every row an executor's stop ends for the next executor", async () => {
    const steps: string[] = []
    let refuse = false
    const waits = registerCapacityWaits(reader(), {
      reader: reader(), writer: writer(),
      recordWake: async (at) => {
        steps.push(`wake ${at === null ? "none" : at - AT} row ${(await row("chat-1"))?.continuesAt === undefined ? "absent" : "present"}`)
        if (refuse) throw new Error("the account store refused the wake")
      },
    })
    const chat = capacityWaitAuthority(reader(), { target: { kind: "chat", sessionId: "chat-1" } })
    const agent = capacityWaitAuthority(reader(), { target: { kind: "workflow-agent", sessionId: "agent-1" } })
    await chat?.arm(AT + 60_000)
    await agent?.arm(AT)
    expect(await row("chat-1")).toMatchObject({ continuesAt: AT + 60_000 })
    expect(await row("agent-1")).toMatchObject({ target: { kind: "workflow-agent", sessionId: "agent-1" }, continuesAt: AT })
    expect(await waits.wakeAt()).toBe(AT)
    await agent?.withdraw("continued")
    await Bun.sleep(0)
    expect(await row("agent-1")).toBeNull()
    expect(steps).toEqual(["wake 60000 row absent", "wake 0 row present", "wake 60000 row present"])

    await chat?.withdraw("message")
    refuse = true
    await expect(chat?.arm(AT) ?? Promise.resolve()).rejects.toThrow("the account store refused the wake")
    expect(await row("chat-1")).toBeNull()
    expect(await waits.wakeAt()).toBeNull()

    refuse = false
    await chat?.arm(AT)
    waits.close()
    await chat?.withdraw("withdrawn")
    expect((await row("chat-1"))?.continuesAt).toBe(AT)
    waits.dispose()
  })

  test("record the model a wait waits for and why, and on a recheck end only the waits whose model can serve now, every wait when a setting changed, and a wait that names no model (PI-MODEL-039, PI-MODEL-063)", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    const opus = capacityWaitAuthority(reader(), { target: { kind: "chat", sessionId: "chat-1" } })
    await opus?.arm(AT, { model: "claude-opus-5.5", reason: "spent" })
    expect(await row("chat-1")).toMatchObject({ continuesAt: AT, unserved: { model: "claude-opus-5.5", reason: "spent" } })
    const ended: string[] = []
    const waiter = (sessionId: string, model?: string) => capacityWaitAuthority(reader(), { target: { kind: "workflow-agent", sessionId } })
      ?.whileWaiting({ ...(model === undefined ? {} : { model }), recheck: () => { ended.push(sessionId) } })
    const releases = [waiter("served", "gpt-6-luna"), waiter("spent", "claude-opus-5.5"), waiter("unnamed")]
    const asked: string[] = []
    waits.recheck(async (sessionId, model) => { asked.push(`${sessionId} ${model}`); return model === "gpt-6-luna" })
    await Bun.sleep(0)
    expect(asked).toEqual(["served gpt-6-luna", "spent claude-opus-5.5"])
    expect(ended.toSorted()).toEqual(["served", "unnamed"])
    ended.length = 0
    waits.recheck()
    expect(ended.toSorted()).toEqual(["served", "spent", "unnamed"])
    for (const release of releases) release?.()
    waits.dispose()
  })

  const waiter = (ended: string[], sessionId: string, model?: string) => capacityWaitAuthority(reader(), { target: { kind: "workflow-agent", sessionId } })
    ?.whileWaiting({ ...(model === undefined ? {} : { model }), recheck: () => { ended.push(sessionId) } })

  test("end a wait as soon as its model serves again: watch only while a wait runs, check a new wait once as it registers, and after each change end the waits whose model now serves, and no wait whose check fails or that names no model (PI-MODEL-039)", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    let onChange: (() => void) | undefined
    let watches = 0
    const serving = new Set(["gpt-6-luna"])
    const asked: string[] = []
    const release = waits.wakeWhenServing({
      watch: (listener) => {
        watches += 1
        onChange = listener
        return () => { onChange = undefined }
      },
      serves: async (sessionId, model) => {
        asked.push(`${sessionId} ${model}`)
        if (model === "broken") throw new Error("the check could not read the session")
        return serving.has(model)
      },
      servingKey: async () => "Personal",
    })
    expect(watches).toBe(0)
    const ended: string[] = []
    const served = waiter(ended, "served", "gpt-6-luna")
    const spent = waiter(ended, "spent", "claude-opus-5.5")
    const failing = waiter(ended, "failing", "broken")
    const unnamed = waiter(ended, "unnamed")
    await Bun.sleep(0)
    expect(watches).toBe(1)
    expect(asked).toEqual(["served gpt-6-luna", "spent claude-opus-5.5", "failing broken"])
    expect(ended).toEqual([])
    served?.()

    asked.length = 0
    onChange?.()
    await Bun.sleep(0)
    expect(asked.toSorted()).toEqual(["failing broken", "spent claude-opus-5.5"])
    expect(ended).toEqual([])
    serving.add("claude-opus-5.5")
    onChange?.()
    await Bun.sleep(0)
    expect(ended).toEqual(["spent"])

    for (const wait of [spent, failing, unnamed]) wait?.()
    expect(onChange).toBeUndefined()
    const later = waiter(ended, "later", "claude-sonnet-5.5")
    await Bun.sleep(0)
    expect(watches).toBe(2)
    serving.add("claude-sonnet-5.5")
    onChange?.()
    await Bun.sleep(0)
    expect(ended).toEqual(["spent", "later"])
    later?.()
    release()
    waits.dispose()
  })

  test("end a wait only when its model changes from not serving to serving, so a wait that no shared limit holds, such as a lost connection, keeps waiting while its model serves (PI-MODEL-039)", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    let onChange: (() => void) | undefined
    const serving = new Set(["gpt-6-luna"])
    const release = waits.wakeWhenServing({
      watch: (listener) => { onChange = listener; return () => { onChange = undefined } },
      serves: async (_sessionId, model) => serving.has(model),
      servingKey: async () => "Personal",
    })
    const change = async () => {
      onChange?.()
      await Bun.sleep(0)
    }
    const ended: string[] = []
    const offline = waiter(ended, "offline", "gpt-6-luna")
    await Bun.sleep(0)
    expect(ended).toEqual([])
    await change()
    await change()
    expect(ended).toEqual([])

    serving.delete("gpt-6-luna")
    await change()
    expect(ended).toEqual([])
    serving.add("gpt-6-luna")
    await change()
    expect(ended).toEqual(["offline"])
    offline?.()
    release()
    waits.dispose()
  })

  test("check each model once per serving key after a change, so a change costs the same however many waits wait for those models", async () => {
    const costs: number[][] = []
    for (const waiting of [6, 60]) {
      const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
      let onChange: (() => void) | undefined
      let checks = 0
      let keys = 0
      const release = waits.wakeWhenServing({
        watch: (listener) => { onChange = listener; return () => {} },
        serves: async () => { checks += 1; return false },
        servingKey: async (sessionId) => { keys += 1; return sessionId.endsWith("-work") ? "Work" : "Personal" },
      })
      const models = ["gpt-6-luna", "claude-opus-5.5", "claude-sonnet-5.5"]
      const releases = Array.from({ length: waiting }, (_, index) => waiter([], `agent-${index}${index % 2 === 0 ? "" : "-work"}`, models[index % models.length]))
      await Bun.sleep(0)
      expect(keys).toBe(waiting)
      const perChange: number[] = []
      for (let change = 0; change < 3; change += 1) {
        checks = 0
        onChange?.()
        await Bun.sleep(0)
        perChange.push(checks)
      }
      expect(keys).toBe(waiting)
      costs.push(perChange)
      for (const wait of releases) wait?.()
      release()
      waits.dispose()
    }
    // Three models, each waited for under two profiles.
    expect(costs).toEqual([[6, 6, 6], [6, 6, 6]])
  })

  test("leave a planned replacement's row of the session as it is", async () => {
    registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    await authorizePlannedSessionContinuation({ reader: reader(), writer: writer(), continuation: { target: { kind: "chat", sessionId: "chat-1" }, handoffId: "handoff" } })
    const wait = capacityWaitAuthority(reader(), { target: { kind: "chat", sessionId: "chat-1" } })
    await wait?.arm(AT)
    expect(await row("chat-1")).toMatchObject({ handoffId: "handoff" })
  })

  test("read the project's rows once, so a change to one wait costs the same however many waits the project holds", async () => {
    const costs: number[] = []
    for (const waiting of [3, 30]) {
      await disposeSupervisorTestContext(ctx)
      ctx = createSupervisorTestContext()
      for (let index = 0; index < waiting; index += 1) await owe({ kind: "chat", sessionId: `chat-${index}` })
      const counter = countStateRequests(reader())
      const waits = registerCapacityWaits(reader(), { reader: counter.reader, writer: writer(), recordWake: async () => {} })
      await waits.wakeAt()
      counter.take()
      const wait = capacityWaitAuthority(reader(), { target: { kind: "chat", sessionId: "new" } })
      await wait?.arm(AT + 1)
      await wait?.withdraw("continued")
      expect(await waits.wakeAt()).toBe(AT)
      costs.push(counter.take().length)
    }
    expect(costs[1]).toBe(costs[0])
  })

  test("continue each owed wait through its owning host: a chat by its Resume, the waiting agents of a workflow by one resume that names them, and a child after its parent's host; a wait whose time has not come is left for the account's wake at its time", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    await owe({ kind: "chat", sessionId: "chat-ok" })
    await owe({ kind: "chat", sessionId: "chat-refused" })
    await owe({ kind: "chat", sessionId: "chat-failed" })
    await owe({ kind: "workflow-agent", sessionId: "agent-a" })
    await owe({ kind: "workflow-agent", sessionId: "agent-b" })
    await owe({ kind: "subagent", sessionId: "child-of-agent" }, { runId: "run-1" })
    await owe({ kind: "subagent", sessionId: "grandchild" }, { runId: "run-2" })
    await owe({ kind: "subagent", sessionId: "child-of-stopped" }, { runId: "run-3" })
    const later = Date.now() + 3_600_000
    await owe({ kind: "chat", sessionId: "chat-later" }, { continuesAt: later })
    await owe({ kind: "chat", sessionId: "chat-latest" }, { continuesAt: later + 60_000 })
    const live = capacityWaitAuthority(reader(), { target: { kind: "chat", sessionId: "chat-live" } })
    await live?.arm(AT)

    const steps: string[] = []
    const continued = await capacityContinuer({
      projectionReader: reader(), liveStore: reader(), ledger: waits, lanes: ctx.continuationLanes,
      manager: sessions(new Map([
        ["chat-ok", { kind: "chat" }], ["chat-later", { kind: "chat" }], ["chat-latest", { kind: "chat" }], ["chat-refused", { kind: "chat" }], ["chat-failed", { kind: "chat" }],
        ["agent-a", { kind: "workflow-agent", workflowId: "workflow-1" }], ["agent-b", { kind: "workflow-agent", workflowId: "workflow-1" }],
        ["agent-parent", { kind: "workflow-agent", workflowId: "workflow-2" }],
        ["child-of-agent", { kind: "subagent", parent: "agent-parent" }],
        ["middle", { kind: "subagent", parent: "chat-ok" }],
        ["grandchild", { kind: "subagent", parent: "middle" }],
        ["stopped-parent", { kind: "workflow-agent", workflowId: "workflow-stopped" }],
        ["child-of-stopped", { kind: "subagent", parent: "stopped-parent" }],
      ] as const)),
      dispatch: resumeDispatch(async (mutation) => {
        const sessionId = mutation.sessionId
        steps.push(`${mutation.type} ${sessionId}`)
        if (sessionId === "chat-failed") throw new Error("the executor could not open the chat")
        return sessionId === "chat-refused" ? { ok: false, error: "the runner refused the resume" } : { ok: true }
      }),
      workflows: {
        resumeWorkflow: async (workflowId, _address, start) => {
          const wake = start !== undefined && "wake" in start ? start.wake : undefined
          steps.push(`workflow ${workflowId} ${typeof wake === "object" ? [...wake.capacity].sort().join(" ") : String(wake)}`)
          return workflowId === "workflow-stopped" ? { kind: "unavailable", message: "the workflow's modules are off" } : { kind: "resumed", sessionId: workflowId }
        },
      },
      settled: () => {},
    })()

    expect(steps.sort()).toEqual([
      "chat.resume chat-failed", "chat.resume chat-ok", "chat.resume chat-refused",
      "subagent.resume child-of-agent", "subagent.resume grandchild", "subagent.resume middle",
      "workflow workflow-1 agent-a-conversation agent-b-conversation",
      "workflow workflow-2 agent-parent-conversation",
      "workflow workflow-stopped stopped-parent-conversation",
    ])
    expect(continued).toMatchObject({ pending: 2, next: later })
    // A continuation that started keeps its row for its run, which withdraws it as it ends.
    for (const id of ["chat-ok", "agent-a", "agent-b", "child-of-agent", "grandchild"]) expect(waits.held(id)).toBe(true)
    expect(await row("chat-ok")).toMatchObject({ continuesAt: AT })
    expect(await row("chat-refused")).toBeNull()
    expect((await row("chat-later"))?.continuesAt).toBe(later)
    expect(waits.held("chat-later")).toBe(false)
    expect((await row("chat-failed"))?.continuesAt).toBe(AT)
    expect((await row("child-of-stopped"))?.continuesAt).toBe(AT)
    expect(waits.held("child-of-stopped")).toBe(false)
    expect((await row("chat-live"))?.continuesAt).toBe(AT)
  })

  test("keep owed an agent a live workflow did not continue and an agent whose session could not be read, and continue no wait a person withdrew before its lane opened", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    await owe({ kind: "workflow-agent", sessionId: "agent-a" })
    await owe({ kind: "workflow-agent", sessionId: "agent-b" })
    await owe({ kind: "workflow-agent", sessionId: "agent-unread" })
    await owe({ kind: "chat", sessionId: "chat-withdrawn" })
    // A person's interrupt of the chat holds its lane while it withdraws the wait.
    const interrupt = Promise.withResolvers<void>()
    const interrupting = ctx.continuationLanes.run("chat-withdrawn", () => interrupt.promise)

    const steps: string[] = []
    const continuing = capacityContinuer({
      projectionReader: reader(), liveStore: reader(), ledger: waits, lanes: ctx.continuationLanes,
      manager: {
        read: async (id) => {
          if (id === "agent-unread") {
            // The continuation read the rows already: the person's interrupt withdraws the chat's wait, then leaves the lane.
            await waits.retire("chat-withdrawn", "message")
            interrupt.resolve()
            throw new Error("the session store is busy")
          }
          return sessions(new Map([["agent-a", { kind: "workflow-agent", workflowId: "workflow-1" }], ["agent-b", { kind: "workflow-agent", workflowId: "workflow-1" }], ["chat-withdrawn", { kind: "chat" }]] as const)).read(id)
        },
      },
      dispatch: resumeDispatch(async (mutation) => {
        steps.push(`${mutation.type} ${mutation.sessionId}`)
        return { ok: true }
      }),
      workflows: {
        // The live run continues only the agent whose attempt is open.
        resumeWorkflow: async (workflowId) => ({ kind: "resumed", sessionId: workflowId, continued: new Set(["agent-a-conversation"]) }),
      },
      settled: () => {},
    })()
    await interrupting

    expect(await continuing).toMatchObject({ pending: 2, next: null })
    expect(steps).toEqual([])
    expect(waits.held("agent-a")).toBe(true)
    for (const id of ["agent-b", "agent-unread"]) {
      expect(waits.held(id)).toBe(false)
      expect((await row(id))?.continuesAt).toBe(AT)
    }
    expect(await row("chat-withdrawn")).toBeNull()
  })
})
