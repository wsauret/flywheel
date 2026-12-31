import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { EventStoreWriterService } from "../../../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { continueCapacityWaits } from "../../../../../../src/orchestration/app-service/executor/execution/capacity-wait-continuation.js"
import { capacityWaitAuthority, registerCapacityWaits } from "../../../../../../src/orchestration/session/control/capacity-wait.js"
import { putCapacityWait, readCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { workflowMembershipReader } from "../../../../../../src/orchestration/session/metadata/workflow-membership.js"
import { buildWorkflowControlInitializedFact } from "../../../../../../src/workflows/control-facts/family.js"
import { buildContextInputSeededFact } from "../../../../../../src/workflows/context-bundle/context-facts.js"
import { composeWorkflowCompanions } from "../../../../../../src/workflows/vm/control/companions.js"
import { replayDecodedWorkflow, transitionDecodedWorkflow } from "../../../../../../src/workflows/vm/control/transition.js"
import { readyAttempt } from "../../../../../../src/workflows/vm/graph/frontier.js"
import { replayWorkflowControl } from "../../../../../../src/workflows/vm/recovery/fact-fold.js"
import { flattenWorkflowView } from "../../../../../../src/workflows/vm/view/view-flatten.js"
import { queueFactsForState } from "../../../../../../src/workflows/view/view-diff.js"
import { workflowParentBinding } from "../../../../../helpers/workflow-parent.js"
import { phaseBindings, phaseControl } from "../../../../workflows/vm/_tree-fixtures.js"
import { publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../../../session/_session-manager-fixtures.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, resumeDispatch, type SupervisorTestContext } from "../../../../../fixtures/runtime-supervisor-fixtures.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

/** A continue time that has come. */
const AT = Date.parse("2026-10-28T02:00:00.000Z")

describe("capacity waits", () => {
  let ctx: SupervisorTestContext
  beforeEach(() => { ctx = createSupervisorTestContext() })
  afterEach(async () => { await disposeSupervisorTestContext(ctx) })

  const reader = () => asAsyncEventReadSurface(ctx.store)
  const writer = () => ctx.runtime.runSync(EventStoreWriterService)
  const row = (sessionId: string) => readCapacityWait(reader(), sessionId)
  const owe = (sessionId: string, continuesAt = AT) => putCapacityWait(writer(), { sessionId, continuesAt })

  async function parallelAgents(workflowId: string) {
    const control = phaseControl(true)
    const resolvedAgents = phaseBindings(true)
    const queue = queueFactsForState(null, flattenWorkflowView(control, resolvedAgents))
    await ctx.manager.publishWorkflow({
      id: workflowId, description: "Parallel work", workflowDefinitionId: "side-by-side", initialRoles: {},
      launchedFrom: await workflowParentBinding(ctx.manager, { workflowDefinitionId: "side-by-side" }),
      facts: [buildContextInputSeededFact("side-by-side", "Work"), buildWorkflowControlInitializedFact({ ...control, aggregateSeq: queue.length + 1 }), ...queue],
    })
    const aggregateId = `workflow:${workflowId}`
    const current = () => replayWorkflowControl(ctx.store.read({ aggregateId }))
    async function commit(event: Parameters<typeof transitionDecodedWorkflow>[1]) {
      const before = current()
      const timestamp = Date.now()
      const { command } = composeWorkflowCompanions(transitionDecodedWorkflow(replayDecodedWorkflow(before), event), {
        queue: flattenWorkflowView(before, resolvedAgents), resolvedAgents, timestamp, addenda: [],
      })
      if (command.kind !== "commit") throw new Error("Expected workflow commit")
      const { facts, expectedSeq } = command.proposal
      const committed = await ctx.manager.commitWorkflow({ workflowId, events: facts.map((fact, index) => ({
        ...fact, aggregateId, sessionId: workflowId, timestamp, ...(index === 0 ? { expectedSeq } : {}),
      })) })
      if (committed.kind !== "stored") throw new Error("Workflow commit conflicted")
    }
    await commit({ type: "START" })
    for (const conversationId of ["agent-a-conversation", "agent-b-conversation"]) {
      const attempt = readyAttempt(current())
      if (!attempt) throw new Error("missing parallel attempt")
      await commit({ type: "ATTEMPT_STARTED", attemptId: attempt.id, conversationId })
    }
    const members = await workflowMembershipReader(reader()).list(workflowId)
    const a = members.find(({ conversationId }) => conversationId === "agent-a-conversation")
    const b = members.find(({ conversationId }) => conversationId === "agent-b-conversation")
    if (!a || !b) throw new Error("missing parallel agents")
    return [a.sessionId, b.sessionId] as const
  }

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
    const chat = capacityWaitAuthority(reader(), "chat-1")
    const agent = capacityWaitAuthority(reader(), "agent-1")
    await chat?.arm(AT + 60_000)
    await agent?.arm(AT)
    expect(await row("chat-1")).toMatchObject({ continuesAt: AT + 60_000 })
    expect(await row("agent-1")).toEqual({ sessionId: "agent-1", continuesAt: AT })
    expect(await waits.wakeAt()).toBe(AT)
    await agent?.withdraw("continued")
    await Bun.sleep(0)
    expect(await row("agent-1")).toBeUndefined()
    expect(steps).toEqual(["wake 60000 row absent", "wake 0 row present", "wake 60000 row present"])

    await chat?.withdraw("message")
    refuse = true
    await expect(chat?.arm(AT) ?? Promise.resolve()).rejects.toThrow("the account store refused the wake")
    expect(await row("chat-1")).toBeUndefined()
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
    const opus = capacityWaitAuthority(reader(), "chat-1")
    await opus?.arm(AT, { model: "claude-opus-5.5", reason: "spent" })
    expect(await row("chat-1")).toMatchObject({ continuesAt: AT, unserved: { model: "claude-opus-5.5", reason: "spent" } })
    await opus?.arm(AT, { model: "claude-opus-5.5", reason: "spent", speed: "fast" })
    expect((await row("chat-1"))?.unserved?.speed).toBe("fast")
    const ended: string[] = []
    const waiter = (sessionId: string, model?: string) => capacityWaitAuthority(reader(), sessionId)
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

  const waiter = (ended: string[], sessionId: string, model?: string, speed?: "fast") => capacityWaitAuthority(reader(), sessionId)
    ?.whileWaiting({ ...(model === undefined ? {} : { model }), ...(speed ? { speed } : {}), recheck: () => { ended.push(sessionId) } })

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
      serves: async (sessionId, model, speed) => {
        if (speed === "fast") return false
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

    const change = async () => {
      onChange?.()
      await Bun.sleep(0)
    }
    asked.length = 0
    await change()
    expect(asked.toSorted()).toEqual(["failing broken", "spent claude-opus-5.5"])
    expect(ended).toEqual([])
    const fast = waiter(ended, "fast", "claude-opus-5.5", "fast")
    await Bun.sleep(0)
    serving.add("claude-opus-5.5")
    await change()
    expect(ended).toEqual(["spent"])

    for (const wait of [spent, fast, failing, unnamed]) wait?.()
    expect(onChange).toBeUndefined()

    // A lost connection restarts the watch while the model still serves.
    // Only a subsequent transition back to serving ends that wait.
    ended.length = 0
    const offline = waiter(ended, "offline", "gpt-6-luna")
    await Bun.sleep(0)
    expect(watches).toBe(2)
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

  test("read the project's rows once, so a change to one wait costs the same however many waits the project holds", async () => {
    const costs: number[] = []
    for (const waiting of [3, 30]) {
      await disposeSupervisorTestContext(ctx)
      ctx = createSupervisorTestContext()
      for (let index = 0; index < waiting; index += 1) await owe(`chat-${index}`)
      const counter = countStateRequests(reader())
      const waits = registerCapacityWaits(reader(), { reader: counter.reader, writer: writer(), recordWake: async () => {} })
      await waits.wakeAt()
      counter.take()
      const wait = capacityWaitAuthority(reader(), "new")
      await wait?.arm(AT + 1)
      await wait?.withdraw("continued")
      expect(await waits.wakeAt()).toBe(AT)
      costs.push(counter.take().length)
    }
    expect(costs[1]).toBe(costs[0])
  })

  test("continue each owed wait through its owning host: a chat by its Resume, the waiting agents of a workflow by one resume that names them, and a child after its parent's host; a wait whose time has not come is left for the account's wake at its time", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    for (const id of ["chat-ok", "chat-refused", "chat-failed", "chat-later", "chat-latest", "chat-live"]) {
      await ctx.manager.createChat({ id, conversationId: `${id}-conversation` })
    }
    const [agentA, agentB] = await parallelAgents("workflow-1")
    const workflow = await publishTestWorkflow(ctx.manager, { id: "workflow-2" })
    const workflowAgent = await startTestWorkflowMember(ctx.manager, ctx.store, workflow)
    const stopped = await publishTestWorkflow(ctx.manager, { id: "workflow-stopped" })
    const stoppedAgent = await startTestWorkflowMember(ctx.manager, ctx.store, stopped)
    await publishTestSubagent(ctx.manager, ctx.baseDir, "child-of-agent", workflowAgent, "workflow-2-conversation")
    await publishTestSubagent(ctx.manager, ctx.baseDir, "child-of-stopped", stoppedAgent, "workflow-stopped-conversation")
    await publishTestSubagent(ctx.manager, ctx.baseDir, "middle", "chat-ok")
    await publishTestSubagent(ctx.manager, ctx.baseDir, "grandchild", "middle")
    for (const id of ["chat-ok", "chat-refused", "chat-failed", agentA, agentB, "child-of-agent", "grandchild", "child-of-stopped"]) await owe(id)
    const later = Date.now() + 3_600_000
    await owe("chat-later", later)
    await owe("chat-latest", later + 60_000)
    const live = capacityWaitAuthority(reader(), "chat-live")
    await live?.arm(AT)

    const steps: string[] = []
    const continued = await continueCapacityWaits({
      signal: new AbortController().signal,
      projectionReader: reader(), liveStore: reader(), ledger: waits, lanes: ctx.lanes,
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
    })

    expect(steps.sort()).toEqual([
      "chat.resume chat-failed", "chat.resume chat-ok", "chat.resume chat-refused",
      "subagent.resume child-of-agent", "subagent.resume grandchild", "subagent.resume middle",
      "workflow workflow-1 agent-a-conversation agent-b-conversation",
      "workflow workflow-2 workflow-2-conversation",
      "workflow workflow-stopped workflow-stopped-conversation",
    ])
    expect(continued).toMatchObject({ pending: 2, next: later })
    // A continuation that started keeps its row for its run, which withdraws it as it ends.
    for (const id of ["chat-ok", agentA, agentB, "child-of-agent", "grandchild"]) expect(waits.held(id)).toBe(true)
    expect(await row("chat-ok")).toMatchObject({ continuesAt: AT })
    expect(await row("chat-refused")).toBeUndefined()
    expect((await row("chat-later"))?.continuesAt).toBe(later)
    expect(waits.held("chat-later")).toBe(false)
    expect((await row("chat-failed"))?.continuesAt).toBe(AT)
    expect((await row("child-of-stopped"))?.continuesAt).toBe(AT)
    expect(waits.held("child-of-stopped")).toBe(false)
    expect((await row("chat-live"))?.continuesAt).toBe(AT)
  })

  test("keep owed an agent a live workflow did not continue and an agent whose session could not be read, and continue no wait a person withdrew before its lane opened", async () => {
    const waits = registerCapacityWaits(reader(), { reader: reader(), writer: writer() })
    const [agentA, agentB] = await parallelAgents("workflow-1")
    const unread = await startTestWorkflowMember(ctx.manager, ctx.store, await publishTestWorkflow(ctx.manager))
    const chat = await ctx.manager.createChat({ id: "chat-withdrawn" })
    for (const id of [agentA, agentB, unread, chat]) await owe(id)
    const store = reader()
    const readPage = store.readPage
    const interrupt = Promise.withResolvers<void>()
    const interrupting = ctx.lanes.run(chat, async () => {
      await interrupt.promise
      await waits.retire(chat, "message")
    })
    using _unreadMetadata = spyOn(store, "readPage").mockImplementation(async (scope, ...args) => {
      if (scope.aggregateId === `session:${unread}`) {
        // The continuation read the waits already, but has not taken the chat's lane.
        interrupt.resolve()
        throw new Error("the session store is busy")
      }
      return readPage(scope, ...args)
    })
    const steps: string[] = []
    const continuing = continueCapacityWaits({
      signal: new AbortController().signal,
      projectionReader: store, liveStore: store, ledger: waits, lanes: ctx.lanes,
      dispatch: resumeDispatch(async (mutation) => {
        steps.push(`${mutation.type} ${mutation.sessionId}`)
        return { ok: true }
      }),
      workflows: {
        // The live run continues only the agent whose attempt is open.
        resumeWorkflow: async (workflowId) => ({ kind: "resumed", sessionId: workflowId, continued: new Set(["agent-a-conversation"]) }),
      },
      settled: () => {},
    })
    await interrupting

    expect(await continuing).toMatchObject({ pending: 2, next: null })
    expect(steps).toEqual([])
    expect(waits.held(agentA)).toBe(true)
    for (const id of [agentB, unread]) {
      expect(waits.held(id)).toBe(false)
      expect((await row(id))?.continuesAt).toBe(AT)
    }
    expect(await row("chat-withdrawn")).toBeUndefined()
  })

  test("leaves a due workflow wait recorded when shutdown closes admission before its lane opens", async () => {
    const workflow = await publishTestWorkflow(ctx.manager)
    const agent = await startTestWorkflowMember(ctx.manager, ctx.store, workflow)
    await owe(agent)
    const store = reader()
    const waits = registerCapacityWaits(store, { reader: store, writer: writer() })
    const stop = new AbortController()
    const queued = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const holding = ctx.lanes.run(agent, () => release.promise)
    const resumed: string[] = []
    const continuing = continueCapacityWaits({
      projectionReader: store, liveStore: store, ledger: waits, signal: stop.signal,
      lanes: {
        run: (id, task) => {
          const next = ctx.lanes.run(id, task)
          queued.resolve()
          return next
        },
      },
      dispatch: resumeDispatch(async () => { throw new Error("Expected workflow resume") }),
      workflows: {
        resumeWorkflow: async (id) => {
          resumed.push(id)
          return { kind: "unavailable", message: "The workflow must wait for the next executor" }
        },
      },
      settled: () => {},
    })
    const finished = Promise.allSettled([continuing])
    try {
      await Promise.race([queued.promise, finished])
      stop.abort()
      waits.close()
    } finally {
      release.resolve()
      await holding
      await finished
      waits.dispose()
    }

    expect(resumed).toEqual([])
    expect(await row(agent)).toMatchObject({ continuesAt: AT })
    expect(waits.held(agent)).toBe(false)
  })
})
