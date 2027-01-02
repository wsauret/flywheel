import { describe, expect, it, spyOn } from "bun:test"
import { join } from "node:path"
import type { EmitFn } from "../../../../src/infra/substrate/events/event-bus"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import type { UnlandedWork } from "../../../../src/infra/substrate/file-mutations/unlanded-work"
import { AllCandidatesExhaustedError } from "../../../../src/orchestration/agent-runtime/llm/errors"
import { ApiError, EnvironmentUnavailable } from "../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types"
import { LOCAL_ENVIRONMENT } from "../../../../src/orchestration/agent-runtime/tools/environment/local-environment"
import type { RuntimeTool } from "../../../../src/orchestration/agent-runtime/tools/types"
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition"
import type { ExecutionEnvironmentLaunch, ModuleExecutionEnvironments } from "../../../../src/orchestration/module-contract/module-execution-environments"
import { WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages"
import { capacityWaitAuthority, registerCapacityWaits } from "../../../../src/orchestration/session/control/capacity-wait"
import { putCapacityWait, readCapacityWait } from "../../../../src/orchestration/session/control/capacity-wait-cell"
import { liveSessionControl } from "../../../../src/orchestration/session/control/live-session-control"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution"
import { attemptBrief } from "../../../helpers/attempt-brief"
import { temporaryDirectories } from "../../../helpers/directories"
import { LANDED, launchFacts, REFUSED, UNLANDED, withExecutionEnvironments, workCopyEnvironment } from "../../../helpers/work-copy"
import { workflowAgentInputs } from "../../../helpers/workflow-agent-inputs"
import { loadedWorkflow } from "../../../helpers/workflow-files"
import { workflowCancel } from "../../../../src/orchestration/workflow-host/runner-types"
import { handoverAuthority } from "../agent-runtime/_command-handover-fixtures"
import { commitWorkflowEvent } from "./_workflow-host-fixtures"
import { CONVERSATION, handoffCall, publishStep, readCall, scriptedWorker, STEP, streamsUntilCut, WORKFLOW } from "./_worker-step-fixtures"

const temporary = temporaryDirectories()
/** A walk that found no candidate whose capacity returns at once, so the attempt runs its agent again. */
const noCapacity = (): ProviderStreamEvent[] => { throw new AllCandidatesExhaustedError({ message: "No access provider can run the model", recovery: { kind: "at", atMs: 0, hold: { kind: "usage_limit", stated: true } } }) }

/** The step of a published workflow whose agent works in the environment that `open` answers. */
async function openedStep(open: ModuleExecutionEnvironments["open"], responses: Parameters<typeof scriptedWorker>[2], overrides: Parameters<typeof scriptedWorker>[4] & { readonly cancel?: ReturnType<typeof workflowCancel> } = {}, maxLLMCalls?: number) {
  const dir = temporary("step-environment-")
  const { store, sessionId, manager, workflow } = await publishStep(dir)
  const authority = handoverAuthority({ reader: store, writer: asAsyncEventWriter(store) })
  const { agentInputs, queues } = workflowAgentInputs(authority.projectionReader, WORKFLOW)
  const notices: unknown[] = []
  const requested = Promise.withResolvers<void>()
  const parked = Promise.withResolvers<void>()
  const emit: EmitFn = (type, { data }) => {
    if (type === "agent.notice.changed") notices.push(data)
    if (type === "agent.turn.parked") parked.resolve()
  }
  const requests: string[] = []
  const unlanded: UnlandedWork[] = []
  const worker = scriptedWorker(dir, authority, responses, (request) => { requests.push(JSON.stringify(request?.messages)); requested.resolve() }, { agentInputs, moduleSelection: withExecutionEnvironments(composeFirstPartyModules(), open), ...overrides }, emit, maxLLMCalls)
  return {
    dir, store, authority, sessionId, manager, workflow, notices, requests, unlanded, agentInputs, requested: requested.promise, parked: parked.promise,
    queue: () => queues.get(STEP.id)!,
    member: () => liveSessionControl(authority.reader, sessionId)!.member!,
    run: (signal?: AbortSignal, id = STEP.id, conversationId = CONVERSATION) => worker({ ...STEP, id }, attemptBrief("work"), signal, conversationId, { toolUses() {}, unlanded: (work) => { unlanded.push(work) } }),
    [Symbol.dispose]: () => { store.close() },
  }
}

describe("a step's execution environment", () => {
  it("opens once for the attempt with the facts of its launch and runs the tools of every run of it", async () => {
    const opened: ExecutionEnvironmentLaunch[] = []
    const ran: string[] = []
    const resolvedAgents = resolveWorkflowAgents(loadedWorkflow({ id: "wf", name: "Workflow", phases: [{ phase: "work", brief: "Do the work.", name: "Work", needs_this_computer: true }] }))
    using step = await openedStep(async (launch) => {
      opened.push(launch)
      return { ...LOCAL_ENVIRONMENT, tool: (id: string, tool: RuntimeTool): RuntimeTool => id !== "read" ? tool : { ...tool, prepareAdmission: undefined, execute: async () => { ran.push(id); return { content: "machine text", outcome: "ok" } } } }
    }, [readCall("read-1"), noCapacity, readCall("read-2"), handoffCall()], { headless: true, resolvedAgents })
    expect((await step.run()).output).toBe("completed")
    expect(opened.map(launchFacts)).toEqual([{ sessionId: step.sessionId, projectRoot: step.dir, executionCwd: step.dir, publishes: false, needsThisComputer: true, headless: true, continued: false }])
    expect(ran).toEqual(["read", "read"])
  })

  it("fails the attempt before its agent starts when the environment cannot open, and never runs it at home", async () => {
    let beforeFailure: (() => Promise<void>) | undefined
    using step = await openedStep(async () => {
      await beforeFailure?.()
      throw new Error("no machine could start")
    }, [handoffCall()])
    await expect(step.run()).rejects.toThrow("no machine could start")
    expect(step.requests).toEqual([])
    expect(liveSessionControl(asAsyncEventReadSurface(step.store), step.sessionId)).toBeUndefined()

    const { reader, writer } = step.authority
    const ledger = registerCapacityWaits(reader, { reader, writer })
    try {
      await putCapacityWait(writer, { sessionId: step.sessionId, continuesAt: Date.now() - 1 })
      ledger.hold(step.sessionId)
      await expect(step.run()).rejects.toThrow("no machine could start")
      expect(step.requests).toEqual([])
      expect(await readCapacityWait(reader, step.sessionId)).toBeUndefined()
      expect(ledger.held(step.sessionId)).toBe(false)

      const successor = capacityWaitAuthority(reader, step.sessionId)!
      const later = Date.now() + 60_000
      beforeFailure = () => successor.arm(later)
      await expect(step.run()).rejects.toThrow("no machine could start")
      expect(await readCapacityWait(reader, step.sessionId)).toMatchObject({ continuesAt: later })
      expect(ledger.held(step.sessionId)).toBe(true)
    } finally { ledger.dispose() }
  })

  it.each([
    ["rejects", async (signal: AbortSignal): Promise<undefined> => { throw signal.reason }],
    ["still returns an environment", async () => LOCAL_ENVIRONMENT],
  ] as const)("ends without a model request when the attempt stops while the environment opens and the open %s", async (_case, answerStop) => {
    const stop = new AbortController()
    const opening = Promise.withResolvers<void>()
    using step = await openedStep(async ({ signal }) => {
      opening.resolve()
      if (!signal) throw new Error("the open received no signal")
      await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }) })
      return answerStop(signal)
    }, [handoffCall()])
    const run = step.run(stop.signal)
    await opening.promise
    expect((await step.manager.read(step.sessionId))?.lifecycleState).toBe("active")
    stop.abort(new Error("stopped by the person"))
    await expect(run).rejects.toThrow("stopped by the person")
    expect((await step.manager.read(step.sessionId))?.lifecycleState).toBe("inactive")
    expect(step.requests).toEqual([])
  })

  it("ends an open that an exit cuts, parks without a model request, and opens for the same session again in the next runtime", async () => {
    const opening = Promise.withResolvers<void>()
    const opened: string[] = []
    let cut = false
    using step = await openedStep(async ({ sessionId, signal }) => {
      opened.push(sessionId)
      opening.resolve()
      return new Promise((_resolve, reject) => { signal!.addEventListener("abort", () => { cut = true; reject(signal!.reason) }, { once: true }) })
    }, [handoffCall()])
    const stop = new AbortController()
    const run = step.run(stop.signal)
    const outcome = run.then(() => "ended", () => "stopped")
    await opening.promise
    step.agentInputs.interrupt(WHOLE_WORKFLOW, "exit")
    expect(await Promise.race([step.parked.then(() => "parked"), outcome, Bun.sleep(25).then(() => "still opening")])).toBe("parked")
    expect(cut).toBe(true)
    expect(step.agentInputs.awaitsPark()).toBe(false)
    stop.abort(new Error("the runtime leaves"))
    expect(await outcome).toBe("stopped")
    expect(step.requests).toEqual([])

    const again = scriptedWorker(step.dir, step.authority, [handoffCall()], undefined, { moduleSelection: withExecutionEnvironments(composeFirstPartyModules(), async ({ sessionId }) => { opened.push(sessionId); return undefined }) })
    expect((await again(STEP, attemptBrief("work"), undefined, CONVERSATION)).output).toBe("completed")
    expect(opened).toEqual([step.sessionId, step.sessionId])
  })

  it("shows on the agent's row what the environment waits for, and opens for the same session again while its module is off", async () => {
    using step = await openedStep(async ({ onWait }) => { onWait("Starting machine"); onWait(undefined); return undefined }, [noCapacity, handoffCall()])
    await step.run()
    expect(step.notices.slice(0, 2)).toEqual([
      { operation: { type: "upsert", notice: expect.objectContaining({ title: "Starting machine", presentation: "session.environment_wait" }) } },
      { operation: { type: "resolve", id: `environment-wait:${step.sessionId}` } },
    ])

    const reopened: string[] = []
    const off = withExecutionEnvironments(composeFirstPartyModules(), async ({ sessionId }) => { reopened.push(sessionId); return undefined }, true)
    const again = scriptedWorker(step.dir, step.authority, [handoffCall()], undefined, { moduleSelection: off })
    await again({ ...STEP, id: "step-1-reopened" }, attemptBrief("work"), undefined, CONVERSATION)
    expect(reopened).toEqual([step.sessionId])
  })

  it("marks the agent's row with the word of its environment while it runs there", async () => {
    using step = await openedStep(async () => workCopyEnvironment({ label: "cloud" }).environment, [handoffCall()])
    await step.run()
    expect([step.notices.at(0), step.notices.at(-1)]).toEqual([
      { operation: { type: "upsert", notice: expect.objectContaining({ title: "cloud", presentation: "session.environment" }) } },
      { operation: { type: "resolve", id: `environment:${step.sessionId}` } },
    ])
  })

  it("names the session of the attempt that a continuation replaces, whose changes did not land, and none for a first attempt", async () => {
    const replaced: (string | undefined)[] = []
    using step = await openedStep(async (launch) => { replaced.push(await launch.replacedSession?.()); return undefined }, [handoffCall()])
    await step.run()
    const deps = { manager: step.manager, projectionReader: step.authority.projectionReader }
    const control = await commitWorkflowEvent(deps, WORKFLOW, step.workflow, { type: "ATTEMPT_FAILED", failure: { attemptId: STEP.id, kind: "context_overflow", reason: "overflow", conversationId: CONVERSATION, toolUses: 1, unlanded: UNLANDED.work } })
    const attemptId = control.attempts.at(-1)!.id
    await commitWorkflowEvent(deps, WORKFLOW, step.workflow, { type: "ATTEMPT_STARTED", attemptId, conversationId: "agent-step-2" }, control)
    await step.run(undefined, attemptId, "agent-step-2")
    expect(replaced).toEqual([undefined, step.sessionId])
  })
})

describe("the landing of a step's work", () => {
  it("lands before the output is checked, and again before the corrected output is", async () => {
    const copy = workCopyEnvironment()
    using step = await openedStep(async () => copy.environment, [handoffCall({}), handoffCall()])
    expect(await step.run()).toMatchObject({ output: "completed", handoffContent: { summary: "done" } })
    expect(copy.log).toEqual(["land handoff", "land handoff", "release settled"])
    expect(step.requests).toHaveLength(2)
  })

  it("refuses a handoff that names a file which did not land, although the copy has it, and accepts one outside the work tree", async () => {
    const resolvedAgents = resolveWorkflowAgents(loadedWorkflow({ id: "wf", name: "Workflow", phases: [{ phase: "work", brief: "Do the work.", name: "Work", output: { fields: { report: { type: "path", description: "The report" } } } }] }))
    const copy = workCopyEnvironment({ holds: (path) => path.startsWith(step.dir), pathExists: async () => true })
    using step = await openedStep(async () => copy.environment, [
      handoffCall({ summary: "done", report: "ignored/report.md" }),
      handoffCall({ summary: "done", report: "/machine/report.md" }),
    ], { resolvedAgents })
    expect(await step.run()).toMatchObject({ output: "completed", handoffContent: { summary: "done", report: "/machine/report.md" } })
    expect(step.requests).toHaveLength(2)
    expect(step.requests[1]).toContain("referenced artifact does not exist: ignored/report.md")
    expect(step.requests[1]).toContain(JSON.stringify(join(step.dir, "ignored/report.md")).slice(1, -1))
    expect(step.requests[1]).toContain("A file that the project ignores never lands")
  })

  it("gives a refused agent its tools and the held input back without a correction, after it names once what a landing leaves behind", async () => {
    const left = ["The branch fix-1 stays on the machine."]
    let landings = 0
    const copy = workCopyEnvironment({
      leftBehind: () => left.shift(),
      land: () => {
        landings += 1
        if (landings === 1) step.queue().enqueueMessage({ text: "Also check the header." })
        return landings < 5 ? REFUSED : LANDED
      },
    })
    using step = await openedStep(async () => copy.environment, [handoffCall(), handoffCall(), readCall("read-1"), handoffCall(), handoffCall(), handoffCall(), handoffCall()])
    expect(await step.run()).toMatchObject({ output: "completed", handoffContent: { summary: "done" } })
    expect(copy.log).toEqual([...Array.from({ length: 5 }, () => "land handoff"), "release settled"])
    expect(step.requests[1]).toContain("fix-1")
    expect(step.requests[1]).not.toContain("Both versions wait")
    expect(step.requests[2]).toContain("Both versions wait in src/a.ts.")
    expect(step.requests[2]).toContain("Also check the header.")
    expect(step.requests[3]).toContain("read-1")
  })

  it("keeps the workspace tools at the turn budget until the conflict is resolved", async () => {
    let landings = 0
    const read: string[] = []
    const copy = workCopyEnvironment({
      land: () => { landings += 1; return landings === 1 ? REFUSED : LANDED },
      tool: (id, tool) => id !== "read" ? tool : { ...tool, prepareAdmission: undefined, execute: async () => { read.push(id); return { content: "both versions", outcome: "ok" } } },
    })
    using step = await openedStep(async () => copy.environment, [readCall("read-1"), handoffCall(), readCall("read-2"), handoffCall()], {}, 1)
    expect(await step.run()).toMatchObject({ output: "completed", handoffContent: { summary: "done" } })
    expect(read).toEqual(["read", "read"])
    expect(copy.log).toEqual(["land handoff", "land handoff", "release settled"])
  })

  it("ends the run without a handoff when the work cannot land, and lands nothing more", async () => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    using step = await openedStep(async () => copy.environment, [handoffCall()])
    expect(await step.run()).toMatchObject({ output: "completed", handoffContent: null })
    expect(step.unlanded).toEqual([UNLANDED.work])
    expect(copy.log).toEqual(["land handoff", "release settled"])
    expect(step.requests).toHaveLength(1)
  })

  it.each([
    ["fails", [(): ProviderStreamEvent[] => { throw new ApiError({ message: "the provider refused the request", recovery: { kind: "none" } }) }]],
    ["cannot use its environment any more", [(): ProviderStreamEvent[] => { throw new EnvironmentUnavailable("no machine could start") }]],
    ["never hands off", [(): ProviderStreamEvent[] => [{ kind: "text_delta", text: "I stop.", blockKey: "text" }, { kind: "done", stopReason: "end_turn" }]]],
  ])("lands once at the end of a run that %s, and reports work that did not", async (_case, responses) => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    using step = await openedStep(async () => copy.environment, responses)
    await step.run().catch(() => undefined)
    expect(copy.log).toEqual(["land end", "release settled"])
    expect(step.unlanded).toEqual([UNLANDED.work])
  })

  it("names the files and the kept copy of a landing that fails", async () => {
    const copy = workCopyEnvironment({ land: () => { throw new Error("the connection closed") }, kept: () => ({ files: ["src/a.ts"], kept: "refs/kept/1" }) })
    using step = await openedStep(async () => copy.environment, [handoffCall()])
    await step.run()
    expect(step.unlanded).toEqual([{ reason: "the connection closed", files: ["src/a.ts"], kept: "refs/kept/1" }])
  })

  it("ends the wait for a landing that hangs at its time limit, and names the files and the kept copy", async () => {
    const limit = new AbortController()
    using timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal)
    const copy = workCopyEnvironment({ land: (purpose) => { limit.abort(); return new Promise(() => { expect(purpose).toBe("end") }) }, kept: () => ({ files: ["src/a.ts"], kept: "refs/kept/1" }) })
    using step = await openedStep(async () => copy.environment, [(): ProviderStreamEvent[] => { throw new ApiError({ message: "the provider refused the request", recovery: { kind: "none" } }) }])
    await step.run().catch(() => undefined)
    expect(timeout).toHaveBeenCalledWith(120_000)
    expect(step.unlanded).toEqual([{ reason: "they did not land within 2 minutes", files: ["src/a.ts"], kept: "refs/kept/1" }])
    expect(copy.log).toEqual(["land end", "release settled"])
  })

  it.each([
    ["the runtime stops the workflow", async () => {}, ["land pause", "release paused"]],
    ["this runtime leaves for the next one", async (step: Awaited<ReturnType<typeof openedStep>>) => { step.agentInputs.interrupt(WHOLE_WORKFLOW, "exit"); await step.parked }, ["release handed_over"]],
    ["the runtime stops the workflow while the agent is parked on an interrupt", async (step: Awaited<ReturnType<typeof openedStep>>) => { await step.member().interrupt("person"); await step.parked }, ["land pause", "release paused"]],
  ] as const)("when %s, it lands at most once and keeps the copy for the Resume", async (_case, before, expected) => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    using step = await openedStep(async () => copy.environment, [streamsUntilCut])
    const stop = new AbortController()
    const run = step.run(stop.signal).catch(() => undefined)
    await step.requested
    await before(step)
    stop.abort()
    await run
    expect(copy.log).toEqual([...expected])
    expect(step.unlanded).toEqual([])
  })

  it("keeps its copy open with nothing landed when a person's interrupt cuts the turn for their queued message", async () => {
    const copy = workCopyEnvironment()
    using step = await openedStep(async () => copy.environment, [streamsUntilCut, () => { copy.log.push("request"); return handoffCall()() }])
    const run = step.run()
    await step.requested
    step.queue().enqueueMessage({ text: "Use the blue palette." })
    expect(await step.member().interrupt("person")).toBe(true)
    expect(await run).toMatchObject({ output: "completed" })
    expect(copy.log).toEqual(["request", "land handoff", "release settled"])
    expect(step.requests[1]).toContain("Use the blue palette.")
  })

  it("keeps the wait for its environment when a person interrupts it with their message queued, and its first request reads the message", async () => {
    const opening = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const copy = workCopyEnvironment()
    using step = await openedStep(async () => { opening.resolve(); await gate.promise; return copy.environment }, [handoffCall()])
    const run = step.run()
    await opening.promise
    step.queue().enqueueMessage({ text: "Use the blue palette." })
    expect(await step.member().interrupt("person")).toBe(true)
    gate.resolve()
    expect(await run).toMatchObject({ output: "completed" })
    expect(step.requests).toHaveLength(1)
    expect(step.requests[0]).toContain("Use the blue palette.")
    expect(copy.log).toEqual(["land handoff", "release settled"])
  })

  it("tells its copy of the Resume in the same runtime, before the agent's next request", async () => {
    const copy = workCopyEnvironment()
    using step = await openedStep(async () => copy.environment, [streamsUntilCut, () => { copy.log.push("request"); return handoffCall()() }])
    const run = step.run()
    await step.requested
    await step.member().interrupt("person")
    await step.parked
    step.agentInputs.resume(WHOLE_WORKFLOW)
    expect(await run).toMatchObject({ output: "completed" })
    expect(copy.log).toEqual(["land pause", `session ${step.sessionId} continues`, "request", "land handoff", "release settled"])
  })

  it.each([
    ["runs", async () => {}, ["land end", "release settled"]],
    ["is parked on an interrupt", async (step: Awaited<ReturnType<typeof openedStep>>) => { await step.member().interrupt("person"); await step.parked }, ["land pause", "land end", "release settled"]],
  ] as const)("a Cancel while the agent %s lands for good and records in its conversation what did not land", async (_case, before, expected) => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    const cancel = workflowCancel()
    using step = await openedStep(async () => copy.environment, [streamsUntilCut], { cancel })
    const stop = new AbortController()
    const run = step.run(stop.signal).catch(() => undefined)
    await step.requested
    await before(step)
    cancel.request()
    stop.abort()
    await run
    expect(copy.log).toEqual([...expected])
    expect(cancel.unlanded).toEqual([{ agent: "Work", work: UNLANDED.work }])
    expect(JSON.stringify(step.store.read({ aggregateId: `conversation:${CONVERSATION}` }).map(({ payload }) => payload))).toContain("refs/kept/1")
  })
})