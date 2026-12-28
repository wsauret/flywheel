import { expect, spyOn, test } from "bun:test"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { composeModuleHosts } from "../../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js"
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js"
import { WorkNotLanded } from "../../../../../src/orchestration/agent-runtime/handoff-failures.js"
import type { AgentOptions, AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createModelReminders } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js"
import { EnvironmentUnavailable } from "../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import type { ExecutionEnvironment } from "../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { LOCAL_ENVIRONMENT } from "../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js"
import * as moduleComposition from "../../../../../src/orchestration/module-contract/module-composition.js"
import type { ExecutionEnvironmentLaunch } from "../../../../../src/orchestration/module-contract/module-execution-environments.js"
import type { SubagentDispatchDeps } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-deps.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { executeChildSessionDeletionPlan } from "../../../../../src/orchestration/session/control/children/child-session-deletion.js"
import { deliverSessionInput } from "../../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { cancelChild } from "../../../../../src/orchestration/session/control/module-session-operations.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import type { DeliveryOutcome } from "../../../../../src/orchestration/session/message-disposition.js"
import { createKeyedLanes } from "../../../../../src/infra/async/ordered-lane.js"
import { continueCapacityWaits } from "../../../../../src/orchestration/app-service/executor/execution/capacity-wait-continuation.js"
import { resumeDispatch } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { registerCapacityWaits } from "../../../../../src/orchestration/session/control/capacity-wait.js"
import { putCapacityWait, readCapacityWait } from "../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { LANDED, launchFacts, REFUSED, UNLANDED, withExecutionEnvironments, workCopyEnvironment } from "../../../../helpers/work-copy.js"
import { asModelClient } from "../../agent-runtime/_model-client.js"
import { handoffCall, readCall } from "../../workflow-host/_worker-step-fixtures.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { childIds, completedRunner, continuationService, createRoot, createUnstartedChild, heldRunner, runs, subagentChildHarnesses, waitForSettled } from "./_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()
const temporary = temporaryDirectories()
const { composeFirstPartyModules } = moduleComposition
const done = (terminal: AgentRunResult["terminal"]): AgentRunResult => ({ servedRequests: 1, durationMs: 1, terminal })

/** `heldRunner`, whose `started` resolves once the child runs: the launch answers before the environment opens. */
function startingRunner() {
  const runner = heldRunner()
  const started = Promise.withResolvers<void>()
  return { ...runner, started: started.promise, createAgent: (options: AgentOptions) => { const agent = runner.createAgent(options); started.resolve(); return agent } }
}

/** A root chat that launches one subagent, whose launch opens an environment through `open`. */
async function rootChat(createAgent: Parameters<typeof createHarness>[0], open: Parameters<typeof withExecutionEnvironments>[1], deps: Partial<SubagentDispatchDeps> = {}) {
  const harness = createHarness(createAgent)
  const root = await createRoot(harness.manager)
  const context = makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot, conversationId: root.conversationId, availableTools: new Set(["read"]) })
  const composition = withExecutionEnvironments(composeFirstPartyModules(), open)
  const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas(), moduleSelection: () => composition, ...deps })
  const launch = (input: { [key: string]: unknown } = {}, toolUseId?: string) => tool.execute({ persona: "general", prompt: "Inspect the assignment.", rationale: TEST_RATIONALE, ...input }, toolUseId === undefined ? context : { ...context, toolUseId })
  return { harness, root, context, composition, tool, launch, child: async () => (await childIds(harness.manager, root.sessionId))[0]! }
}

test("a subagent of a chat on this computer opens its own environment with the facts of its launch, gives its copy to the handoff, and releases it once after it", async () => {
  const copy = workCopyEnvironment()
  const opened: ExecutionEnvironmentLaunch[] = []
  const calls: AgentOptions[] = []
  const shown: RuntimeEvent[] = []
  const chat = await rootChat(completedRunner(calls), async (launch) => {
    opened.push(launch)
    launch.onWait("Starting machine")
    // The parent's card links the child while its environment starts, so the card can show the wait.
    expect(shown.filter(({ type }) => type === "agent.subagent.dispatched")).toHaveLength(1)
    return copy.environment
  }, { onRenderEvent: (event) => { shown.push(event) } })
  try {
    await chat.launch({ needs_this_computer: true }, "launch")
    await waitForSettled(chat.harness, chat.root.sessionId)
    const child = await chat.child()
    expect(opened.map(launchFacts)).toEqual([{ sessionId: child, projectRoot: chat.harness.projectRoot, executionCwd: chat.context.executionCwd, publishes: false, needsThisComputer: true, headless: false, continued: false }])
    expect(opened[0]?.signal).toBeInstanceOf(AbortSignal)
    expect(calls[0]?.runtimeSurfaces?.executionEnvironment).toBe(copy.environment)
    expect(calls[0]?.runtimeSurfaces?.handoff?.workCopy).toBe(copy.environment.workCopy!)
    expect(copy.log).toEqual(["release settled"])
    expect(runs(chat.harness.store, child).at(-1)).toMatchObject({ status: "completed", needsThisComputer: true })
  } finally { await chat.harness.close() }
})

test("a Resume opens the environment again for the same session with the facts of the first launch, also while its module is off", async () => {
  const opened: ExecutionEnvironmentLaunch[] = []
  const open = async (launch: ExecutionEnvironmentLaunch) => { opened.push(launch); return undefined }
  const runner = startingRunner()
  let composition = withExecutionEnvironments(composeFirstPartyModules(), open)
  const chat = await rootChat(runner.createAgent, open, { moduleSelection: () => composition })
  try {
    await chat.launch({ needs_this_computer: true })
    await runner.started
    runner.results[0]!.resolve(done({ kind: "completed" }))
    await waitForSettled(chat.harness, chat.root.sessionId)
    composition = withExecutionEnvironments(composeFirstPartyModules(), open, true)
    const child = await chat.child()
    expect(await chat.tool.processResume(child, { ...chat.context, toolUseId: "resume" })).toMatchObject({ outcome: "ok" })
    await chat.harness.backgroundTasks.terminateAll()
    expect(opened.map(launchFacts).map(({ sessionId, needsThisComputer }) => ({ sessionId, needsThisComputer }))).toEqual([{ sessionId: child, needsThisComputer: true }, { sessionId: child, needsThisComputer: true }])
  } finally { await chat.harness.close() }
})

test("a launch says whether it works where its chat's experiment was measured", async () => {
  const opened: ExecutionEnvironmentLaunch[] = []
  const chat = await rootChat(completedRunner([]), async (launch) => { opened.push(launch); return undefined })
  try {
    await chat.launch()
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(await opened[0]!.repeatsMeasurement()).toBe(false)
    const measuredIn = async (workDir: string) => {
      const facts = createSessionFactWriter({ sessionId: chat.root.sessionId, writer: chat.harness.writer })
      await facts.record({
        type: "experiment.initialized", version: 1, actor: "flywheel",
        payload: { segment: 0, name: "speed", metricName: "latency_ms", metricUnit: "ms", direction: "lower", measureCommand: "measure", checksCommand: null, workDir, maxIterations: null, protectedPaths: [], sealedPaths: [] },
      })
      facts.dispose()
      return await opened[0]!.repeatsMeasurement()
    }
    expect(await measuredIn(join(chat.context.executionCwd, "elsewhere"))).toBe(false)
    expect(await measuredIn(chat.context.executionCwd)).toBe(true)
  } finally { await chat.harness.close() }
})

test("Ship works elsewhere also in its parent's work tree, so the parent's work lands before Ship reads the changed files", async () => {
  const parent = workCopyEnvironment({ holds: () => true, land: () => landings.shift()! })
  const landings = [REFUSED, LANDED]
  const opened: ExecutionEnvironmentLaunch[] = []
  const chat = await rootChat(heldRunner().createAgent, async (launch) => { opened.push(launch); return undefined }, { inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: parent.environment } })
  const ship = { persona: "ship", prompt: "Publish the verified change.", publication: [{ repository: ".", files: ["selected.ts"] }] }
  try {
    expect(await chat.launch(ship)).toMatchObject({ outcome: "error", content: expect.stringContaining("Both versions wait in src/a.ts.") })
    expect(opened).toEqual([])
    expect((await chat.tool.execute({ ...ship, rationale: TEST_RATIONALE }, { ...chat.context, toolUseId: "ship" })).outcome).toBe("ok")
    await chat.harness.backgroundTasks.terminateAll()
    expect(opened.map(launchFacts)).toMatchObject([{ publishes: true, needsThisComputer: false }])
  } finally { await chat.harness.close() }
})

test("work that a handoff could not land fails the subagent and tells its parent the files and the kept copy", async () => {
  const copy = workCopyEnvironment()
  const runner = startingRunner()
  const chat = await rootChat(runner.createAgent, async () => copy.environment)
  try {
    await chat.launch()
    await runner.started
    runner.results[0]!.reject(new WorkNotLanded(UNLANDED.work))
    await waitForSettled(chat.harness, chat.root.sessionId)
    const run = runs(chat.harness.store, await chat.child()).at(-1)
    expect(run).toMatchObject({ status: "failed" })
    expect(JSON.stringify(run)).toContain("The file changes did not reach the project: src/a.ts still conflicts. Files: src/a.ts. Flywheel kept the changes as refs/kept/1.")
    expect(copy.log).toEqual(["release settled"])
  } finally { await chat.harness.close() }
})

test.each([
  ["ends without a handoff", done({ kind: "completed" })],
  ["fails", done({ kind: "api_error", message: "failed", recovery: { kind: "none" } })],
] as const)("a subagent that %s lands once at its end, and never reads as completed when its work did not land", async (_case, result) => {
  const copy = workCopyEnvironment({ land: () => UNLANDED })
  const runner = startingRunner()
  const chat = await rootChat(runner.createAgent, async () => copy.environment)
  try {
    await chat.launch()
    await runner.started
    runner.results[0]!.resolve(result)
    await waitForSettled(chat.harness, chat.root.sessionId)
    const completed = chat.harness.store.read({ aggregateId: `session:${await chat.child()}`, types: ["subagent.completed"] }).at(-1)
    expect(completed?.payload).toMatchObject({ status: "failed", isError: true, unlanded: UNLANDED.work, result: expect.stringContaining("Flywheel kept the changes as refs/kept/1.") })
    expect(copy.log).toEqual(["land end", "release settled"])
  } finally { await chat.harness.close() }
})

test.each([
  ["person", ["land pause", "release paused"]],
  ["exit", ["release handed_over"]],
] as const)("an interrupt by the %s lands %j", async (by, expected) => {
  const copy = workCopyEnvironment({ land: () => UNLANDED })
  const runner = startingRunner()
  const chat = await rootChat(runner.createAgent, async () => copy.environment)
  try {
    await chat.launch()
    await runner.started
    const child = await chat.child()
    await liveChildRun(chat.harness.reader, child)!.child.interrupt(by)
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(copy.log).toEqual([...expected])
    expect(runs(chat.harness.store, child).at(-1)?.status).not.toBe("failed")
  } finally { await chat.harness.close() }
})

test("a subagent cancelled while its environment opens starts no agent, and its open sees the abort", async () => {
  const opening = Promise.withResolvers<void>()
  const runner = heldRunner()
  const chat = await rootChat(runner.createAgent, async ({ signal, onWait }) => {
    onWait("Starting machine")
    opening.resolve()
    await new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => { reject(signal.reason) }, { once: true }) })
    return undefined
  })
  try {
    // The launch answers while the environment still opens, once it states its wait.
    expect((await chat.launch()).outcome).toBe("ok")
    await opening.promise
    await chat.harness.backgroundTasks.terminateAll()
    expect(runner.options).toEqual([])
  } finally { await chat.harness.close() }
})

test("a subagent whose environment cannot open fails without an agent, and its parent reads the reason", async () => {
  const runner = heldRunner()
  const chat = await rootChat(runner.createAgent, async () => { throw new Error("no machine could start") })
  try {
    expect((await chat.launch()).outcome).toBe("ok")
    await waitForSettled(chat.harness, chat.root.sessionId)
    const completed = chat.harness.store.read({ aggregateId: `session:${await chat.child()}`, types: ["subagent.completed"] }).at(-1)
    expect(completed?.payload).toMatchObject({ status: "failed", result: expect.stringContaining("no machine could start") })
    expect(runner.options).toEqual([])
  } finally { await chat.harness.close() }
})

test("a resumed child retires its due capacity wait when its environment fails before generation", async () => {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  const { reader, writer } = harness
  const ledger = registerCapacityWaits(reader, { reader, writer })
  const host = continuationService(harness, runner.createAgent, {
    moduleSelection: () => withExecutionEnvironments(composeFirstPartyModules(), async () => { throw new Error("cannot reopen") }),
  })
  try {
    const { childSessionId: sessionId, parentSessionId } = await createUnstartedChild(harness.manager, harness.projectRoot)
    await putCapacityWait(writer, { sessionId, continuesAt: Date.now() - 1 })
    const wake = await continueCapacityWaits({
      projectionReader: reader, liveStore: reader, ledger, signal: new AbortController().signal, lanes: createKeyedLanes(),
      dispatch: resumeDispatch(async (mutation) => {
        expect((await host.service.resume(mutation.sessionId)).outcome).toBe("ok")
        await waitForSettled(harness, parentSessionId)
        return { ok: true }
      }),
      workflows: { resumeWorkflow: async () => { throw new Error("unexpected workflow") } },
      settled() {},
    })
    expect(wake).toEqual({ pending: 0, next: null })
    expect(runs(harness.store, sessionId)).toMatchObject([{ status: "failed", result: expect.stringContaining("cannot reopen") }])
    expect(runner.options).toEqual([])
    expect(await readCapacityWait(reader, sessionId)).toBeUndefined()
    expect(ledger.held(sessionId)).toBe(false)
  } finally {
    ledger.dispose()
    await host.close()
    await harness.close()
  }
})

test("parallel children of a chat open independent environments after landing, and a conflict stops dispatch", async () => {
  const landed = Promise.withResolvers<typeof LANDED>()
  const landingStarted = Promise.withResolvers<void>()
  let conflict = true
  const parent = workCopyEnvironment({ holds: () => true, land: () => {
    if (conflict) return REFUSED
    landingStarted.resolve()
    return landed.promise
  } })
  const calls: AgentOptions[] = []
  const copies: ExecutionEnvironment[] = []
  const snapshots: string[] = []
  const chat = await rootChat(completedRunner(calls), async ({ executionCwd }) => {
    snapshots.push(readFileSync(join(executionCwd, "root.txt"), "utf8"))
    const copy = workCopyEnvironment().environment
    copies.push(copy)
    return copy
  }, {
    inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: parent.environment },
  })
  try {
    expect(await chat.launch({}, "conflict")).toMatchObject({ outcome: "error", content: expect.stringContaining("Both versions wait in src/a.ts.") })
    expect(await childIds(chat.harness.manager, chat.root.sessionId)).toEqual([])
    conflict = false
    const launches = Promise.all(["first", "second"].map((id) => chat.launch({}, id)))
    await landingStarted.promise
    expect(await childIds(chat.harness.manager, chat.root.sessionId)).toEqual([])
    writeFileSync(join(chat.context.executionCwd, "root.txt"), "root edit")
    landed.resolve(LANDED)
    expect((await launches).map(({ outcome }) => outcome)).toEqual(["ok", "ok"])
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(snapshots).toEqual(["root edit", "root edit"])
    const used = new Set(calls.map((call) => call.runtimeSurfaces?.executionEnvironment))
    for (const copy of copies) expect(used.has(copy)).toBe(true)
  } finally { await chat.harness.close() }
})

test("a nested child in its parent's work tree shares the environment, and one elsewhere starts after the parent's work landed", async () => {
  const answers = [LANDED, REFUSED, UNLANDED]
  const parent = workCopyEnvironment({ holds: (directory) => directory === chat.context.executionCwd, land: () => answers.shift()! })
  const own = workCopyEnvironment()
  const calls: AgentOptions[] = []
  const opened: ExecutionEnvironmentLaunch[] = []
  const events: RuntimeEvent[] = []
  const chat: Awaited<ReturnType<typeof rootChat>> = await rootChat(completedRunner(calls), async (launch) => { opened.push(launch); return own.environment }, {
    parentPurpose: "subagent",
    inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: parent.environment }, onRenderEvent: (event) => { events.push(event) },
  })
  try {
    await chat.launch()
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(opened).toEqual([])
    expect(calls[0]?.runtimeSurfaces?.executionEnvironment).toBe(parent.environment)
    expect(calls[0]?.runtimeSurfaces?.handoff?.workCopy).toBeUndefined()
    // The end of the child ends its commands in the shared copy, and lands nothing.
    expect(parent.log.splice(0)).toEqual([`child ${await chat.child()} ended`])

    // A child that needs this computer works elsewhere, also from the parent's directory.
    await chat.tool.execute({ persona: "general", prompt: "Use the device.", rationale: TEST_RATIONALE, needs_this_computer: true }, { ...chat.context, toolUseId: "elsewhere" })
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(opened).toHaveLength(1)
    expect(parent.log).toEqual(["land child"])
    expect(own.log).toEqual(["release settled"])

    for (const [toolUseId, reason] of [["conflict", "Both versions wait in src/a.ts."], ["lost", "Flywheel kept the changes as refs/kept/1."]] as const) {
      const refused = await chat.tool.execute({ persona: "general", prompt: "Use the device.", rationale: TEST_RATIONALE, needs_this_computer: true }, { ...chat.context, toolUseId })
      expect(refused).toMatchObject({ outcome: "error", content: expect.stringContaining(reason) })
    }
    expect(calls).toHaveLength(2)
  } finally { await chat.harness.close() }
})

/** What a parent on another computer works in: its copy of `workTree` alone, so no other directory of this computer exists there. */
function copyOf(workTree: string, land?: Parameters<typeof workCopyEnvironment>[0]) {
  const holds = (directory: string) => directory === workTree || directory.startsWith(`${workTree}${sep}`)
  const { log, environment } = workCopyEnvironment({ holds, ...land })
  return { log, environment: { ...environment, directory: async (from: string, requested: string, label: string) => {
    const directory = resolve(from, requested)
    if (!holds(directory) || directory.endsWith("only-home")) throw new Error(`${label} does not exist on the machine: ${directory}`)
    return directory
  } } }
}

test.each([
  ["a general child", { persona: "general" }],
  ["a child that needs this computer", { persona: "general", needs_this_computer: true }],
  ["Ship", { persona: "ship", publication: [{ repository: ".", files: ["selected.ts"] }] }],
])("%s starts in a directory that only this computer has, after the work of its parent on another computer landed", async (_case, input) => {
  const workTree = realpathSync(temporary("work-tree-"))
  const elsewhere = realpathSync(temporary("elsewhere-"))
  const parent = copyOf(workTree)
  const opened: ExecutionEnvironmentLaunch[] = []
  const chat = await rootChat(heldRunner().createAgent, async (launch) => { opened.push(launch); return undefined }, { inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: parent.environment } })
  try {
    const launch = (cwd: string, toolUseId: string) => chat.tool.execute({ prompt: "Do the work.", rationale: TEST_RATIONALE, ...input, cwd }, { ...chat.context, executionCwd: workTree, toolUseId })
    // A directory that neither computer has refuses with the parent's words and lands nothing.
    expect(await launch(join(elsewhere, "missing"), "missing")).toMatchObject({ outcome: "error", content: expect.stringContaining("does not exist on the machine") })
    expect(parent.log).toEqual([])
    expect(await launch(elsewhere, "elsewhere")).toMatchObject({ outcome: "ok" })
    await chat.harness.backgroundTasks.terminateAll()
    expect(parent.log).toEqual(["land child"])
    expect(opened.map(({ executionCwd }) => executionCwd)).toEqual([elsewhere])
    expect(await chat.harness.manager.read(await chat.child())).toMatchObject({ executionCwd: elsewhere })
  } finally { await chat.harness.close() }
})

test("a directory of the parent's work tree that its copy lacks refuses a child that would share the copy", async () => {
  const workTree = realpathSync(temporary("work-tree-"))
  mkdirSync(join(workTree, "only-home"))
  const parent = copyOf(workTree)
  const chat = await rootChat(heldRunner().createAgent, async () => undefined, { parentPurpose: "subagent", inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, executionEnvironment: parent.environment } })
  try {
    const refused = await chat.tool.execute({ persona: "general", prompt: "Do the work.", rationale: TEST_RATIONALE, cwd: "only-home" }, { ...chat.context, executionCwd: workTree })
    expect(refused).toMatchObject({ outcome: "error", content: expect.stringContaining("does not exist on the machine") })
    expect(parent.log).toEqual([])
  } finally { await chat.harness.close() }
})

test("a subagent's real handoff lands before its output is checked, and a refused landing gives it tools and messages back", async () => {
  const landings = [LANDED, REFUSED, LANDED]
  const copy = workCopyEnvironment({ land: () => landings.shift()! })
  const requests: string[] = []
  let deliver: () => Promise<DeliveryOutcome | undefined> = async () => undefined
  let delivered: DeliveryOutcome | undefined
  const responses = [handoffCall({}), handoffCall(), readCall("read-1"), handoffCall()]
  const chat = await rootChat((options) => newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, async () => asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(request) {
      requests.push(JSON.stringify(request.messages))
      if (requests.length === 3) delivered = await deliver()
      yield* responses[requests.length - 1]!()
    },
  })), async () => copy.environment)
  deliver = async () => deliverSessionInput({ manager: chat.harness.manager, projectionReader: chat.harness.reader, eventWriter: chat.harness.writer }, await chat.child(), { text: "Also check the header.", producer: { kind: "human" } })
  try {
    await chat.launch()
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(copy.log).toEqual(["land handoff", "land handoff", "land handoff", "release settled"])
    expect(requests).toHaveLength(4)
    expect(requests[2]).toContain("Both versions wait in src/a.ts.")
    expect(delivered).toEqual({ status: "delivered", startsTurn: false })
    expect(requests[3]).toContain("read-1")
    expect(requests[3]).toContain("Also check the header.")
    expect(runs(chat.harness.store, await chat.child()).at(-1)).toMatchObject({ status: "completed" })
  } finally { await chat.harness.close() }
})

test("a subagent whose environment ends for good fails with the reason after one failed call, lands its work, and does not run again", async () => {
  const reason = "AWS refuses the identity of this computer."
  let ended = false
  const copy = workCopyEnvironment({ tool: (id, tool) => id !== "read" ? tool : { ...tool, prepareAdmission: undefined, execute: async () => { ended = true; throw new Error(reason) } } })
  const environment: ExecutionEnvironment = { ...copy.environment, facts: async (cwd) => {
    if (ended) throw new EnvironmentUnavailable(reason)
    return await LOCAL_ENVIRONMENT.facts(cwd)
  } }
  let runners = 0
  let requests = 0
  const chat = await rootChat((options) => {
    runners += 1
    return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, async () => asModelClient({
      accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      messagesToAppend: createModelReminders("test-model", 100_000),
      async *streamWithTools() {
        requests += 1
        yield* readCall(`read-${requests}`)()
      },
    }))
  }, async () => environment)
  try {
    await chat.launch()
    await waitForSettled(chat.harness, chat.root.sessionId)
    const run = runs(chat.harness.store, await chat.child()).at(-1)
    expect(run).toMatchObject({ status: "failed" })
    expect(JSON.stringify(run)).toContain(`failed mid-run: ${reason}`)
    expect({ runners, requests }).toEqual({ runners: 1, requests: 1 })
    expect(copy.log).toEqual(["land end", "release settled"])
  } finally { await chat.harness.close() }
})

test("a subagent whose background work cannot be recorded still lands and releases its work once", async () => {
  const copy = workCopyEnvironment({ land: () => UNLANDED })
  const runner = startingRunner()
  const chat = await rootChat(runner.createAgent, async () => copy.environment)
  try {
    await chat.launch()
    await runner.started
    const { putInFlight } = chat.harness.writer
    let refused = 0
    using _writes = spyOn(chat.harness.writer, "putInFlight").mockImplementation(async (sessionId, kind, ...rest) => {
      if (kind !== QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND) return putInFlight(sessionId, kind, ...rest)
      refused += 1
      throw new Error("the store refused the notice")
    })
    runner.options[0]!.runtimeSurfaces!.background!.tasks.track({ done: Promise.resolve({ status: "completed", content: "done" }), meta: { id: "command-1", type: "bash", description: "build", toolUseId: "command-1" } })
    runner.results[0]!.resolve(done({ kind: "completed" }))
    await waitForSettled(chat.harness, chat.root.sessionId)
    expect(refused).toBeGreaterThan(0)
    expect(copy.log).toEqual(["land end", "release settled"])
    expect(runs(chat.harness.store, await chat.child()).at(-1)).toMatchObject({ status: "failed", unlanded: UNLANDED.work })
  } finally { await chat.harness.close() }
})

/** A child that a person interrupted, whose changes did not land at the pause. `end` cancels or deletes it as the kernel does. */
async function interruptedChild(land: (purpose: string, child: { sessionId: string; harness: ReturnType<typeof createHarness> }) => Promise<void> = async () => {}, answer = (environment: ExecutionEnvironment): ExecutionEnvironment | undefined => environment) {
  const opened: ExecutionEnvironmentLaunch[] = []
  const copy = workCopyEnvironment({ land: async (purpose) => { await land(purpose, { sessionId, harness: chat.harness }); return UNLANDED } })
  const runner = startingRunner()
  const resumed = Promise.withResolvers<void>()
  const chat: Awaited<ReturnType<typeof rootChat>> = await rootChat(runner.createAgent, async (launch) => {
    opened.push(launch)
    if (launch.settles) return answer(copy.environment)
    if (opened.length > 1) resumed.resolve()
    return copy.environment
  })
  await chat.launch()
  await runner.started
  const sessionId = await chat.child()
  await liveChildRun(chat.harness.reader, sessionId)!.child.interrupt("person")
  await waitForSettled(chat.harness, chat.root.sessionId)
  const { manager, reader, writer, projectRoot } = chat.harness
  const store = { ...projectFolders(projectRoot), reader, projectionReader: reader, writer, read: manager.read, deliverNotification: async () => false }
  const end = async (how: "person" | "agent" | "deletion") => {
    using _installed = spyOn(moduleComposition, "composeFirstPartyModules").mockReturnValue(chat.composition)
    if (how === "deletion") return await executeChildSessionDeletionPlan({ ...store, finalizeDeletionTarget: async () => [] }, await manager.admitDeletion(sessionId))
    const session = await manager.read(sessionId)
    return await cancelChild({ ...store, hosts: composeModuleHosts([]), modules: NO_MODULE_SERVICES }, { kind: "subagent", sessionId, session: session! }, how)
  }
  const completions = () => chat.harness.store.read({ aggregateId: `session:${sessionId}`, types: ["subagent.completed"] }).map(({ payload }) => payload)
  return { chat, copy, opened, resumed: resumed.promise, sessionId, runner, end, completions }
}

test.each([["person", "stopped"], ["agent", "cancelled"], ["deletion", "stopped"]] as const)("the end of an interrupted subagent by a %s lands its kept work, and its result names what did not land", async (how, status) => {
  const child = await interruptedChild(async (purpose, { sessionId, harness }) => {
    // A module can record its landing in the agent's session, which is no change of the run.
    if (purpose === "end") await harness.writer.appendBatch([buildSessionMetadataAppend(sessionId, { type: "session.label.updated", version: 1, actor: "flywheel", payload: { label: "landed", shortLabel: "landed", name: "landed", lastUpdated: new Date().toISOString() } })])
  })
  try {
    expect(child.copy.log).toEqual(["land pause", "release paused"])
    await child.end(how)
    expect(child.copy.log).toEqual(["land pause", "release paused", "land end", "release settled"])
    expect(child.opened.map(({ sessionId, settles }) => ({ sessionId, settles }))).toEqual([{ sessionId: child.sessionId, settles: undefined }, { sessionId: child.sessionId, settles: true }])
    expect(child.completions()).toMatchObject([{ status, isError: true, unlanded: UNLANDED.work, result: expect.stringContaining("Flywheel kept the changes as refs/kept/1.") }])
    expect(child.runner.options).toHaveLength(1)
  } finally { await child.chat.harness.close() }
})

test("a Cancel of an interrupted subagent that has no environment of its own lands nothing", async () => {
  const child = await interruptedChild(undefined, () => undefined)
  try {
    expect(await child.end("person")).toEqual({ ok: true, status: "stopped" })
    expect(child.copy.log).toEqual(["land pause", "release paused"])
    expect(child.opened.map(({ settles }) => settles)).toEqual([undefined, true])
    expect(child.completions()).toMatchObject([{ status: "stopped" }])
    expect(child.completions()[0]).not.toHaveProperty("unlanded")
  } finally { await child.chat.harness.close() }
})

test("a Cancel of an interrupted subagent whose environment does not open says that its work did not land", async () => {
  const child = await interruptedChild(undefined, () => { throw new Error("the machine is gone") })
  try {
    expect(await child.end("person")).toEqual({ ok: true, status: "stopped" })
    expect(child.completions()).toMatchObject([{ status: "stopped", unlanded: { files: [] }, result: expect.stringContaining("the machine is gone") }])
  } finally { await child.chat.harness.close() }
})

test("a Resume that starts during the landing of a Cancel wins, and the Cancel releases only its own environment after the resumed run opened another", async () => {
  const order: string[] = []
  const canceled = workCopyEnvironment({ land: async () => {
    expect(await child.chat.tool.processResume(child.sessionId, { ...child.chat.context, toolUseId: "resume" })).toMatchObject({ outcome: "ok" })
    await child.resumed
    order.push(...canceled.log, "resumed run opened")
    return LANDED
  } })
  const child: Awaited<ReturnType<typeof interruptedChild>> = await interruptedChild(undefined, () => canceled.environment)
  try {
    expect(await child.end("person")).toMatchObject({ ok: false, error: expect.stringContaining("Cancellation was not confirmed") })
    expect(child.completions()).toEqual([])
    expect(runs(child.chat.harness.store, child.sessionId).at(-1)?.status).toBe("created")
    expect(order).toEqual(["land end", "resumed run opened"])
    expect(canceled.log).toEqual(["land end", "release settled"])
    expect(child.opened.map(({ settles }) => settles)).toEqual([undefined, true, undefined])
    // The environment of the resumed run stays in use.
    expect(child.copy.log).toEqual(["land pause", "release paused"])
  } finally { await child.chat.harness.close() }
})
