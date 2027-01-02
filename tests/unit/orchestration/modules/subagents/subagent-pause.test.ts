import { expect, test } from "bun:test"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { composeModuleHosts } from "../../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types.js"
import { readPendingTurnEnd } from "../../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { liveChildRun, liveChildRuns, onLiveWorkChanged } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { readOwedWork } from "../../../../../src/orchestration/session/control/owed-work.js"
import { createChildSessionControl } from "../../../../../src/orchestration/session/control/messaging/child-session-control.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { registerTestChildRun } from "../../../../helpers/live-child-run.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { continuationParentHost, continuationService, createRoot, childIds, heldRunner, runs, sessionStoreReaches, subagentChildHarnesses, waitForSettled } from "./_subagent-child-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js"
import type { ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import type { ExecutionEnvironment } from "../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import type { SubagentDispatchDeps } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-deps.js"
import { deliverSessionInput } from "../../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"
import { withExecutionEnvironments, workCopyEnvironment } from "../../../../helpers/work-copy.js"
import { asModelClient } from "../../agent-runtime/_model-client.js"
import { handoffCall } from "../../workflow-host/_worker-step-fixtures.js"
import { createChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { turnEndOfEntry } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-user-inputs.js"

const createHarness = subagentChildHarnesses()

// The interrupt pauses what the child runs, and the Resume continues only
// what that interrupt paused, from the saved turn ends alone, so it holds
// across a restart of the service (PI-AGENT-177).
test.each(["person", "agent"] as const)("an interrupt of a subagent by the %s ends its command and pauses its subagent, and its Resume continues that subagent alone", async (by) => {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  const root = await createRoot(harness.manager)
  const access = makeContext().capabilityAccess
  const host = continuationService(harness, runner.createAgent, {}, async () => rootHost.runner)
  const children = createChildSessionControl({
    manager: harness.manager, reader: harness.reader, projectionReader: harness.reader, writer: harness.writer, ...projectFolders(harness.projectRoot),
    modules: composeModuleServices([["subagents", host.service]]), deliverNotification: async () => false,
    hosts: () => composeModuleHosts([]), interrupt: async () => false,
  })
  const rootHost = continuationParentHost(harness, root.sessionId, root.conversationId, runner.createAgent, undefined, access, children)
  const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId, availableTools: new Set(["read"]) })
  const dispatch = { agentRegistry: repoDefinitions().personas() }
  try {
    const launched = await harness.tool(root.sessionId, { ...dispatch, inheritableRuntimeSurfaces: rootHost.surfaces }).execute({ persona: "general", prompt: "Inspect the assignment.", rationale: TEST_RATIONALE }, context)
    const parent: string = JSON.parse(launched.content).session_id
    const conversation = runs(harness.store, parent).at(-1)!.conversationId!
    const { tasks } = runner.options[0]!.runtimeSurfaces!.background!
    const launchNested = async (name: string): Promise<string> => {
      const child = await harness.tool(parent, { ...dispatch, backgroundTasks: tasks }).execute({ persona: "general", prompt: `Inspect ${name}.`, rationale: TEST_RATIONALE }, { ...context, conversationId: conversation, toolUseId: `launch-${name}` })
      return JSON.parse(child.content).session_id
    }
    const running = await launchNested("running")
    const heldByPerson = await launchNested("heldByPerson")
    const heldByAgent = await launchNested("heldByAgent")
    await liveChildRun(harness.reader, heldByPerson)!.child.interrupt("person")
    await liveChildRun(harness.reader, heldByAgent)!.child.interrupt("agent")
    const command = Promise.withResolvers<BackgroundWorkResult>()
    tasks.track({ done: command.promise, meta: { id: "tests", type: "background_command", description: "bun test", toolUseId: "tests-call", notificationKey: "command:tests" }, kill: { run: () => { command.resolve({ status: "failed", content: "Background command ended by signal SIGTERM", exit: { signal: "SIGTERM" } }) } } })

    expect(await liveChildRun(harness.reader, parent)!.child.interrupt(by)).toBe(true)
    const end = (id: string) => readPendingTurnEnd(harness.reader, runs(harness.store, id).at(-1)!.conversationId!)
    expect(await end(running)).toEqual({ reason: "paused", pausedBy: "runtime", withParent: true })
    expect(await end(heldByPerson)).toEqual({ reason: "paused", pausedBy: "person" })
    expect(await end(heldByAgent)).toEqual({ reason: "paused", pausedBy: "agent" })
    const held = await harness.reader.readInFlight(parent, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    expect(held.map(({ key }) => key)).toEqual(["command:tests"])
    expect(JSON.stringify(held)).toContain("This work stopped because your turn was interrupted.")

    expect(await host.service.resume(parent)).toMatchObject({ outcome: "ok" })
    const resumed = runner.options.at(-1)!
    const { modules } = continuationParentHost(harness, parent, conversation, runner.createAgent, resumed.runtimeSurfaces!.background!, access, children)
    await resumed.lifecycle.onRuntimeAssembled?.({ modules })
    expect(liveChildRun(harness.reader, running)).toBeDefined()
    expect(resumed.runtimeSurfaces!.background!.tasks.liveWorkReferences()).toContainEqual({ kind: "session", sessionId: running })
    expect([heldByPerson, heldByAgent].map((id) => liveChildRun(harness.reader, id))).toEqual([undefined, undefined])
  } finally { await host.close(); await rootHost.owner.close(); await harness.close() }
})

test("the parent agent's interrupt cuts its live child while the store holds the child's saved state", async () => {
  const harness = createHarness(heldRunner().createAgent)
  const cut: string[] = []
  const release = registerTestChildRun(harness.reader, { sessionId: "child", runId: "run", parentSessionId: "parent", parentConversationId: "conversation", parentToolCallId: "dispatch" })
  const children = createChildSessionControl({
    manager: { ...harness.manager, read: () => new Promise(() => {}) }, reader: harness.reader, projectionReader: harness.reader, writer: harness.writer, ...projectFolders(harness.projectRoot),
    modules: composeModuleServices([]), deliverNotification: async () => false,
    hosts: () => composeModuleHosts([]), interrupt: async (id) => { cut.push(id); return true },
  })
  try {
    void children.interrupt("another parent", "child")
    void children.interrupt("parent", "child")
    await Bun.sleep(1)
    expect(cut).toEqual(["child"])
  } finally { release(); await harness.close() }
})

// The exit cuts every live run at once, the interrupted subagent's own
// subagents among them. The person's interrupt reached them first, at every
// depth, so the next start continues none of them, and the Resume does
// (PI-AGENT-177, PI-INTERACTION-102).
test("an exit right after a person's interrupt of a subagent leaves its subagents at every depth paused with it", async () => {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, availableTools: new Set(["read"]) })
    const chain: string[] = []
    let parent = root
    for (const name of ["child", "grandchild", "great-grandchild"]) {
      const tasks = runner.options.at(-1)?.runtimeSurfaces?.background?.tasks
      const launched = await harness.tool(parent.sessionId, { agentRegistry: repoDefinitions().personas(), ...(tasks ? { backgroundTasks: tasks } : {}) })
        .execute({ persona: "general", prompt: `Inspect as the ${name}.`, rationale: TEST_RATIONALE }, { ...context, conversationId: parent.conversationId, toolUseId: `launch-${name}` })
      const sessionId: string = JSON.parse(launched.content).session_id
      parent = { sessionId, conversationId: runs(harness.store, sessionId).at(-1)!.conversationId! }
      chain.push(sessionId)
    }

    // Each cut tells the live-work listeners, which show it on the parent's card.
    const shown = new Set<string>()
    const stopObserving = onLiveWorkChanged(harness.reader, (key) => {
      const id = key.slice("session:".length)
      if (liveChildRun(harness.reader, id)?.child.interruptedBy !== undefined) shown.add(id)
    })
    const interrupted = liveChildRun(harness.reader, chain[0]!)!.child.interrupt("person")
    stopObserving()
    expect([...shown].toSorted()).toEqual(chain.toSorted())
    await Promise.all(liveChildRuns(harness.reader).map((control) => control.child.interrupt("exit")))
    expect(await interrupted).toBe(true)

    const withParent = { reason: "paused", pausedBy: "runtime", withParent: true } as const
    expect(await Promise.all(chain.map((id) => readPendingTurnEnd(harness.reader, runs(harness.store, id).at(-1)!.conversationId!)))).toEqual([{ reason: "paused", pausedBy: "person" }, withParent, withParent])
    expect(await Promise.all(chain.map((id) => readOwedWork(harness.reader, id)))).toEqual([undefined, undefined, undefined])
  } finally { await harness.close() }
})

const TEXT = "Use the blue palette."
const waitCall = (): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id: "wait-1", name: "process", input: { action: "wait", soft_timeout: 60 } } }, { kind: "done", stopReason: "tool_use" }]

/** A launched child with a real loop whose model answers request N with `answers[N]`, or holds it until an abort where the
 *  answer is "hold". `log` lists the openings, landings and releases of the child's environment. */
async function modelChild(answers: readonly ("hold" | (() => ProviderStreamEvent[]))[], { deps = {}, tool, land, open = async () => {} }: { land?: NonNullable<Parameters<typeof workCopyEnvironment>[0]>["land"]; deps?: Partial<SubagentDispatchDeps>; tool?: ExecutionEnvironment["tool"]; open?: () => Promise<void> } = {}) {
  const copy = workCopyEnvironment({ ...(tool ? { tool } : {}), ...(land ? { land } : {}) })
  const requests: string[] = []
  const requested = answers.map(() => Promise.withResolvers<void>())
  const shown: RuntimeEvent[] = []
  const options: AgentOptions[] = []
  const harness = createHarness((input) => { options.push(input); return newTestRunner({ ...input, runtimeSurfaces: { ...input.runtimeSurfaces, launcher: refusingLauncher }, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, async () => asModelClient({
    accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test-model", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(request) {
      const index = requests.push(JSON.stringify(request.messages)) - 1
      requested[index]?.resolve()
      const answer = answers[index]
      if (answer !== "hold") { yield* answer!(); return }
      await new Promise<void>((resolve) => { request.signal?.addEventListener("abort", () => resolve(), { once: true }) })
    },
  })) })
  const root = await createRoot(harness.manager)
  const composition = withExecutionEnvironments(composeFirstPartyModules(), async () => { copy.log.push("open"); await open(); return copy.environment })
  const launcher = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas(), moduleSelection: () => composition, onRenderEvent: (event) => { shown.push(event) }, ...deps })
  const launched = launcher.execute({ persona: "general", prompt: "Inspect the assignment.", rationale: TEST_RATIONALE },
    makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId, availableTools: new Set(["read"]), toolUseId: "launch" }))
  const sessionId = async () => (await childIds(harness.manager, root.sessionId))[0]!
  return {
    harness, root, options, requests, requested: requested.map(({ promise }) => promise), log: copy.log, launched, sessionId,
    async message(text: string, from?: "parent") {
      return deliverSessionInput({ manager: harness.manager, projectionReader: harness.reader, eventWriter: harness.writer }, await sessionId(), { text, producer: from ? { kind: "session", sessionId: root.sessionId, conversationId: root.conversationId, toolUseId: "message", hop: 0, envelope: { name: "root", relation: "parent", waits: false } } : { kind: "human" } })
    },
    async interrupt(by: "person" | "agent" | "exit" = "person") { return liveChildRun(harness.reader, await sessionId())!.child.interrupt(by) },
    pausedCards: () => shown.filter(({ type }) => type === "agent.subagent.paused").length,
    /** The turn ends, messages and tool results of the saved conversation, in order. */
    async saved() {
      const id = await sessionId();
      const tree = (await tryOpenConversationTree({ sessionId: id, conversationId: runs(harness.store, id).at(-1)!.conversationId!, store: harness.reader, writer: harness.writer }))!
      try {
        return (await tree.getBranch()).flatMap((entry) => {
          const end = turnEndOfEntry(entry)
          if (end) return [end.reason === "paused" ? `interrupted by ${end.pausedBy}` : end.reason]
          if (entry.kind !== "message") return []
          if (entry.message.kind === "toolResult") return [`result ${entry.message.toolUseId}${entry.message.interrupted ? " interrupted" : ""}`]
          return entry.message.kind === "user" && entry.message.origin !== "system" ? [JSON.stringify(entry.message.content).includes(TEXT) ? TEXT : "other user message"] : []
        })
      } finally { tree.dispose() }
    },
    rows: async () => (harness.sessionStore.get(await sessionId())?.outputBlocks() ?? []).flatMap((block) => block.kind === "system" ? [block.message] : block.kind === "userMessage" && block.content === TEXT ? [`${TEXT}${block.pending ? " (queued)" : ""}`] : []),
    async run() { return runs(harness.store, await sessionId()).at(-1)! },
    async close() { await harness.close() },
  }
}

/** Holds the save of each message to the child, from `holding` until `release` or `fail`. */
function gateMessageSave(writer: Awaited<ReturnType<typeof modelChild>>["harness"]["writer"]) {
  const holding = Promise.withResolvers<void>()
  const save = Promise.withResolvers<void>()
  const { swapInFlight, putInFlight } = writer
  const gated = async (kind: string) => { if (kind === QUEUED_USER_INPUT_IN_FLIGHT_KIND) { holding.resolve(); await save.promise } }
  writer.swapInFlight = async (...args) => { if (args[4] !== null) await gated(args[1]); return swapInFlight(...args) }
  writer.putInFlight = async (...args) => { await gated(args[1]); return putInFlight(...args) }
  return { holding: holding.promise, release: () => { save.resolve() }, fail: (error: Error) => { save.reject(error) } }
}

test("a person's interrupt of a subagent with their message queued cuts only the turn, and the next request reads the message in the same environment", async () => {
  const child = await modelChild(["hold", handoffCall()])
  try {
    await child.launched
    await child.requested[0]
    expect(await child.message(TEXT)).toEqual({ status: "delivered", startsTurn: false })
    expect(await child.interrupt()).toBe(true)
    await waitForSettled(child.harness, child.root.sessionId)
    expect({ requests: child.requests.length, log: child.log, pausedCards: child.pausedCards(), status: (await child.run()).status })
      .toEqual({ requests: 2, log: ["open", "land handoff", "release settled"], pausedCards: 0, status: "completed" })
    expect(child.requests[1]!.split(TEXT)).toHaveLength(2)
  } finally { await child.close() }
})

test("the transcript of a cut turn states the interruption once and the message once, and the parent keeps one running child", async () => {
  const child = await modelChild(["hold", "hold"])
  try {
    await child.launched
    await child.requested[0]
    await child.message(TEXT)
    await child.interrupt()
    await child.requested[1]
    expect((await child.saved()).slice(-2)).toEqual(["interrupted by person", TEXT])
    await sessionStoreReaches(child.harness, () => child.harness.sessionStore.get(child.harness.sessionStore.allIds().at(-1)!)?.outputBlocks().some((block) => block.kind === "userMessage" && block.content === TEXT && !block.pending) === true)
    expect(await child.rows()).toEqual(["Interrupted", TEXT])
    expect(child.harness.backgroundTasks.processRecords().map(({ status }) => status)).toEqual(["running"])
    expect(liveChildRun(child.harness.reader, await child.sessionId())!.child.interruptedBy).toBeUndefined()
    expect(await liveChildRun(child.harness.reader, await child.sessionId())!.state()).toBe("running")
    // The message is taken, so the next interrupt is the run's.
    expect(await child.interrupt()).toBe(true)
    await waitForSettled(child.harness, child.root.sessionId)
    expect((await child.saved()).slice(-3)).toEqual(["interrupted by person", TEXT, "interrupted by person"])
    expect({ status: (await child.run()).status, cards: child.pausedCards(), requests: child.requests.length, log: child.log }).toEqual({ status: "paused", cards: 1, requests: 2, log: ["open", "land pause", "release paused"] })
  } finally { await child.close() }
})

test("a double press before the message is read cuts one turn", async () => {
  const child = await modelChild(["hold", handoffCall()])
  try {
    await child.launched
    await child.requested[0]
    await child.message(TEXT)
    expect(await Promise.all([child.interrupt(), child.interrupt()])).toEqual([true, true])
    await waitForSettled(child.harness, child.root.sessionId)
    expect((await child.saved()).filter((entry) => entry.startsWith("interrupted") || entry === TEXT)).toEqual(["interrupted by person", TEXT])
    expect(child.requests).toHaveLength(2)
  } finally { await child.close() }
})

test("an interrupt cuts a running tool call, and the message follows its interrupted result", async () => {
  const running = Promise.withResolvers<void>()
  const child = await modelChild([() => [{ kind: "tool_use", toolCall: { id: "read-1", name: "read", input: { file_path: "a.txt" } } }, { kind: "done", stopReason: "tool_use" }], handoffCall()], {
    tool: (id, tool) => id !== "read" ? tool : { ...tool, prepareAdmission: undefined, execute: (_input, context) => new Promise((_resolve, reject) => {
      context.signal?.addEventListener("abort", () => reject(new DOMException("cut", "AbortError")), { once: true })
      running.resolve()
    }) },
  })
  try {
    await child.launched
    await running.promise
    await child.message(TEXT)
    await child.interrupt()
    await waitForSettled(child.harness, child.root.sessionId)
    expect(await child.saved()).toEqual(["other user message", "result read-1 interrupted", "interrupted by person", TEXT, "result handoff-1"])
    expect({ requests: child.requests.length, log: child.log, status: (await child.run()).status }).toEqual({ requests: 2, log: ["open", "land handoff", "release settled"], status: "completed" })
  } finally { await child.close() }
})

test.each(["slot", "environment"] as const)("an interrupt while the child waits for its %s with the message queued ends no wait, and its first request reads the message", async (wait) => {
  const gate = Promise.withResolvers<void>()
  const slots = createChildSlotRegistry(1)
  const other = wait === "slot" ? slots.acquire() : undefined
  const opening = Promise.withResolvers<void>()
  const child = await modelChild([handoffCall()], { deps: { childSlots: slots }, open: async () => { opening.resolve(); if (wait === "environment") await gate.promise } })
  try {
    if (wait === "environment") await opening.promise
    else await child.launched
    expect(await child.message(TEXT)).toMatchObject({ status: "delivered" })
    expect(await child.interrupt()).toBe(true)
    if (other?.status === "acquired") other.reservation.release()
    gate.resolve()
    await child.requested[0]
    await waitForSettled(child.harness, child.root.sessionId)
    expect(child.requests[0]).toContain(TEXT)
    expect({ log: child.log, cards: child.pausedCards(), status: (await child.run()).status }).toEqual({ log: ["open", "land handoff", "release settled"], cards: 0, status: "completed" })
  } finally { await child.close() }
})

test.each([["slot", 1], ["slot", 2], ["environment", 1]] as const)("a message whose save outlasts the child's wait for its %s cuts the request that started without it once, after %i interrupts", async (wait, presses) => {
  const gate = Promise.withResolvers<void>()
  const slots = createChildSlotRegistry(1)
  const other = wait === "slot" ? slots.acquire() : undefined
  const opening = Promise.withResolvers<void>()
  const child = await modelChild(["hold", "hold"], { deps: { childSlots: slots }, open: async () => { opening.resolve(); if (wait === "environment") await gate.promise } })
  const save = gateMessageSave(child.harness.writer)
  try {
    if (wait === "environment") await opening.promise
    else await child.launched
    const sending = child.message(TEXT)
    await save.holding
    const interrupting = Promise.all(Array.from({ length: presses }, () => child.interrupt()))
    if (other?.status === "acquired") other.reservation.release()
    gate.resolve()
    await child.requested[0]
    expect(child.requests[0]).not.toContain(TEXT)
    save.release()
    expect(await sending).toMatchObject({ status: "delivered" })
    expect(await interrupting).toEqual(Array.from({ length: presses }, () => true))
    // Without the cut, request 1 never ends, so this comes before the wait for request 2.
    expect(await child.saved()).toContain("interrupted by person")
    await child.requested[1]
    expect(child.requests[1]!.split(TEXT)).toHaveLength(2)
    expect((await child.saved()).slice(-2)).toEqual(["interrupted by person", TEXT])
    await sessionStoreReaches(child.harness, () => child.harness.sessionStore.get(child.harness.sessionStore.allIds().at(-1)!)?.outputBlocks().some((block) => block.kind === "userMessage" && block.content === TEXT && !block.pending) === true)
    expect(await child.rows()).toEqual(["Interrupted", TEXT])
    expect({ requests: child.requests.length, log: child.log, cards: child.pausedCards(), status: (await child.run()).status }).toEqual({ requests: 2, log: ["open"], cards: 0, status: "created" })
  } finally { save.release(); gate.resolve(); await child.close() }
})

test.each([["person", "turn"], ["parent", "turn"], ["failed save", "turn"], ["person", "work"], ["parent", "work"]] as const)("an interrupt that overtakes the save of a message, %s, cuts the %s at once and then follows who sent it", async (from, cuts) => {
  const child = await modelChild([cuts === "turn" ? "hold" : waitCall, "hold"])
  const ended = Promise.withResolvers<BackgroundWorkResult>()
  const kills: string[] = []
  const save = gateMessageSave(child.harness.writer)
  try {
    await child.launched
    child.options[0]!.runtimeSurfaces!.background!.tasks.track({ done: ended.promise, meta: { id: "command", type: "background_command", description: "build", toolUseId: "call" }, kill: { run: (source) => { kills.push(source); ended.resolve({ status: "interrupted", content: "" }) } } })
    await child.requested[0]
    const control = liveChildRun(child.harness.reader, await child.sessionId())!
    if (cuts === "work") while (await control.state() !== "waiting_on_work") await Bun.sleep(1)
    const sending = child.message(TEXT, from === "parent" ? "parent" : undefined)
    await save.holding
    const interrupting = child.interrupt()
    if (from === "failed save") {
      save.fail(new Error("the store is closed"))
      await expect(sending).rejects.toThrow("the store is closed")
    } else {
      save.release()
      expect(await sending).toMatchObject({ status: "delivered" })
    }
    expect(await interrupting).toBe(true)
    if (from === "person") await child.requested[1]
    else await waitForSettled(child.harness, child.root.sessionId)
    expect((await child.saved()).filter((entry) => entry === "interrupted by person" || entry === TEXT)).toEqual(from === "failed save" ? ["interrupted by person"] : ["interrupted by person", TEXT])
    expect({ status: (await child.run()).status, requests: child.requests.length, cards: child.pausedCards(), kills }).toEqual(from === "person" ? { status: "created", requests: 2, cards: 0, kills: [] } : { status: "paused", requests: 1, cards: 1, kills: ["pause"] })
  } finally { save.release(); ended.resolve({ status: "interrupted", content: "" }); await child.close() }
})

test("an interrupt with only the parent agent's message queued still waits for the person", async () => {
  const child = await modelChild(["hold"])
  try {
    await child.launched
    await child.requested[0]
    await child.message(TEXT, "parent")
    expect(await child.interrupt()).toBe(true)
    await waitForSettled(child.harness, child.root.sessionId)
    expect({ status: (await child.run()).status, requests: child.requests.length, cards: child.pausedCards() }).toEqual({ status: "paused", requests: 1, cards: 1 })
    expect((await child.saved()).slice(-2)).toEqual(["interrupted by person", TEXT])
  } finally { await child.close() }
})

test("a cut turn leaves the child's command and subagent running, and the run's own interrupt pauses them", async () => {
  const child = await modelChild(["hold", "hold"])
  const ended = Promise.withResolvers<BackgroundWorkResult>()
  try {
    await child.launched
    await child.requested[0]
    const { tasks } = child.options[0]!.runtimeSurfaces!.background!
    const kills: string[] = []
    for (const type of ["background_command", "subagent"] as const) tasks.track({ done: ended.promise, meta: { id: type, type, description: type, toolUseId: `call-${type}` }, kill: { run: (source) => { kills.push(`${type} ${source}`); ended.resolve({ status: "interrupted", content: "" }) } } })
    await child.message(TEXT)
    await child.interrupt()
    await child.requested[1]
    expect(kills).toEqual([])
    await child.interrupt()
    expect(kills).toEqual(["background_command pause", "subagent pause"])
  } finally { ended.resolve({ status: "interrupted", content: "" }); await child.close() }
})

test("an interrupt while the handoff lands cuts the handoff, and the child reads the message before it hands off again", async () => {
  const landing = Promise.withResolvers<void>()
  let landings = 0
  const child = await modelChild([handoffCall(), handoffCall()], { land: async (purpose, signal) => {
    landings += 1
    if (purpose === "handoff" && landings === 1) {
      landing.resolve()
      await new Promise<void>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(new DOMException("cut", "AbortError")), { once: true }) })
    }
    return { kind: "landed" }
  } })
  try {
    await child.launched
    await child.requested[0]
    await child.message(TEXT)
    await landing.promise
    expect(await child.interrupt()).toBe(true)
    await waitForSettled(child.harness, child.root.sessionId)
    expect({ status: (await child.run()).status, log: child.log, saved: await child.saved() }).toEqual({ status: "completed", log: ["open", "land handoff", "land handoff", "release settled"], saved: ["other user message", "result handoff-1 interrupted", "interrupted by person", TEXT, "result handoff-1"] })
  } finally { await child.close() }
})

test("a message that the person takes back right after the cut leaves the run interrupted with one record", async () => {
  const child = await modelChild(["hold"])
  try {
    await child.launched
    await child.requested[0]
    await child.message(TEXT)
    const live = liveChildRun(child.harness.reader, await child.sessionId())!
    const cut = live.child.interrupt("person")
    expect(await live.recallQueuedMessage!()).toMatchObject({ text: TEXT })
    expect(await cut).toBe(true)
    expect({ status: (await child.run()).status, saved: await child.saved(), requests: child.requests.length }).toEqual({ status: "paused", saved: ["other user message", "interrupted by person"], requests: 1 })
  } finally { await child.close() }
})

test("a message that a person's interrupt overtakes before its save starts answers held, so its sender resumes the child", async () => {
  const child = await modelChild(["hold"])
  try {
    await child.launched
    await child.requested[0]
    const live = liveChildRun(child.harness.reader, await child.sessionId())!
    const sending = child.message(TEXT)
    expect(await live.child.interrupt("person")).toBe(true)
    expect(await sending).toEqual({ status: "held", reason: "interrupted" })
    expect({ status: (await child.run()).status, saved: await child.saved() }).toEqual({ status: "paused", saved: ["other user message", "interrupted by person", TEXT] })
  } finally { await child.close() }
})
