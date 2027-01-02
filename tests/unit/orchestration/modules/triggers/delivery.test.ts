import { expect, spyOn, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime.js"
import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectWakes } from "../../../../../src/orchestration/app-service/account/projects/project-wakes.js"
import { composeModuleProcessServices } from "../../../../../src/orchestration/app-service/executor/execution/module-service-host.js"
import { startModulePolicy } from "../../../../../src/orchestration/config/policy/module-policy.js"
import { watchProjection } from "../../../../../src/orchestration/modules/triggers/facts.js"
import { triggersModule } from "../../../../../src/orchestration/modules/triggers/module.js"
import { triggerService } from "../../../../../src/orchestration/modules/triggers/service.js"
import { moduleRuntimeServices } from "../../../../helpers/module-runtime-services.js"
import { createTriggerTool } from "../../../../../src/orchestration/modules/triggers/tool.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { createOrderedLane } from "../../../../../src/infra/async/ordered-lane.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { createChatSessionControl } from "../../../../../src/orchestration/app-service/supervisor/chat-session-control.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"
import { interruptOwedWork, readOwedWork } from "../../../../../src/orchestration/session/control/owed-work.js"
import { createWatches, type Assignment } from "../../../../../src/orchestration/modules/triggers/lifecycle.js"
import { recoverProject } from "../../../../helpers/project-recovery.js"
import { deliverTrigger, receivedTrigger } from "../../../../../src/orchestration/modules/triggers/delivery.js"
import { liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { readSessionMessageEntries } from "../../../../../src/orchestration/session/conversation/session-message-entries.js"
import { interruptedTurnEnd } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"
import { accountAt, projectFolders } from "../../../../helpers/directories.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { appendTurnEnd, createStoredChatSession } from "../../chat/_chat-session-agent-runtime-fixtures.js"
import { continuationParentHost, continuationService, createRoot, heldRunner, runs, subagentChildHarnesses, waitForSettled } from "../subagents/_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()
const assignment = { ownerId: "root", targetId: "root", batchId: "change", watchId: "checks", text: "Check again.", final: false, valid: () => true }

test("an overdue timer travels from the tool through a reopened account and executor to an idle chat without a client", async () => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const root = await createRoot(harness.manager)
  await harness.manager.updateLifecycleState(root.sessionId, "inactive")
  const { chat, calls, parked } = await createStoredChatSession({ ...root, ...harness, seed: async () => {} })
  const control = createChatSessionControl({ store: harness.reader, sessionId: root.sessionId, lane: createOrderedLane(), runner: () => chat })
  const host = continuationService(harness, agent.createAgent, {}, async () => { control.attach(); return chat })
  const account = accountAt(join(harness.projectRoot, "account"))
  const start = (restoring: boolean) => {
    const store = createAccountProjectRegistry(account)
    const project = store.open(harness.projectRoot).id
    const done = Promise.withResolvers<void>()
    const wakes = createProjectWakes({
      store, lane: "installed",
      ...(restoring ? {} : { clock: { now: () => 0, sleep: async (_ms, signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())) } }),
      wake: async () => {
        await executor.wake().then(done.resolve, done.reject)
        return { owed: false, at: null, next: null }
      },
    })
    const executor = composeModuleProcessServices([triggersModule], () => ["triggers"], {
      ...host.services, onStored: harness.store.onStored, admitModule: async () => true, projectionReader: restoring ? harness.reader : { ...harness.reader }, onSelectionChanged: () => () => {},
      reportDeadline: (source, at) => wakes.report(project, at, source),
    })
    executor.start()
    return { wakes, store, executor, done, async close() { wakes.dispose(); await executor.dispose(); await store.dispose() } }
  }
  let runtime = start(false)
  try {
    const service = triggersModule.runtime.create(moduleRuntimeServices({ modules: runtime.executor.services }))
    const moduleRuntimes = composeModuleRuntimes([["triggers", service]])
    const context = dispatchedToolContext({ ...host.services.directories, ...root, moduleRuntimes, retrievalSessionId: root.sessionId, artifactScopeId: root.sessionId })
    const result = await createTriggerTool(() => true).execute({ action: "timer", at: "2025-01-01T00:00:00Z", instructions: "Report" }, context)
    expect(result.outcome).toBe("ok")
    expect(runtime.store.moduleDeadlines("installed")).toHaveLength(1)
    expect(calls).toHaveLength(0)
    await runtime.close()
    runtime = start(true)
    runtime.wakes.start()
    await runtime.done.promise
    expect(runtime.store.moduleDeadlines("installed")).toHaveLength(0)
    await parked(1)
    await runtime.executor.wake()
    expect(calls).toHaveLength(1)
  } finally {
    await runtime.close()
    control.vacate()
    await chat.dispose()
    await host.close()
    await harness.close()
  }
})

test.each(["wake replay", "cold re-enable", "disable", "stop"])("executor shutdown preserves only selected, active deadlines: %s", async (cut) => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const host = continuationService(harness, agent.createAgent)
  const { sessionId } = await createRoot(harness.manager)
  const account = accountAt(join(harness.projectRoot, "account"))
  const store = createAccountProjectRegistry(account)
  const project = store.open(harness.projectRoot).id
  const wakes = createProjectWakes({ store, lane: "installed", wake: async () => ({ owed: false, at: null, next: null }) })
  const configPath = join(harness.projectRoot, "flywheel.toml")
  const { policy, dispose } = await startModulePolicy({ configPath })
  const start = () => {
    const executor = composeModuleProcessServices([triggersModule], () => policy.state().capabilities, {
      ...host.services, onStored: harness.store.onStored, publish: () => undefined,
      onSelectionChanged: listener => policy.onChange(listener),
      reportDeadline: (source, at) => wakes.report(project, at, source),
    })
    policy.onChange(executor.reconcile)
    executor.start()
    return executor
  }
  let executor = start()
  const at = Date.now() + 3600_000
  try {
    const service = executor.services.get(triggerService)!
    const id = await service.register(sessionId, sessionId, { kind: "timer", at, everySeconds: null }, "Report")
    expect(store.moduleDeadlines("installed")).toEqual([{ project, source: "triggers", at }])
    if (cut === "wake replay") {
      const projection = watchProjection(harness.reader)
      const replay = projection.replay
      let reads = 0
      using _cut = spyOn(projection, "replay").mockImplementation(async () => {
        const state = await replay()
        if (++reads === 2) executor.closeAdmission()
        return state
      })
      await executor.wake()
      expect(reads).toBe(2)
    } else if (cut === "stop") {
      await service.control({ action: "stop", id })
    } else {
      writeFileSync(configPath, 'disabled_modules = ["triggers"]')
      await policy.refresh()
      await executor.dispose()
      expect(store.moduleDeadlines("installed")).toEqual([])
      if (cut === "cold re-enable") {
        executor = start()
        writeFileSync(configPath, "disabled_modules = []")
        await policy.refresh()
      }
    }
  } finally {
    await executor.dispose()
    wakes.dispose()
    await store.dispose()
    await dispose()
    await host.close()
    await harness.close()
  }
  const reopened = createAccountProjectRegistry(account)
  try {
    const active = cut === "wake replay" || cut === "cold re-enable"
    expect(reopened.moduleDeadlines("installed")).toEqual(active ? [{ project, source: "triggers", at }] : [])
  } finally {
    await reopened.dispose()
  }
})

test.each([false, true])("a root watch uses the attached chat without human provenance or a second turn (interrupted=%s)", async (interrupted) => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const root = await createRoot(harness.manager)
  await harness.manager.updateLifecycleState(root.sessionId, "inactive")
  const { chat, calls, parked } = await createStoredChatSession({ ...root, ...harness, seed: async (tree) => {
    if (interrupted) await appendTurnEnd(tree, interruptedTurnEnd("person"))
  } })
  const control = createChatSessionControl({ store: harness.reader, sessionId: root.sessionId, lane: createOrderedLane(), runner: () => chat })
  let valid = true
  const host = continuationService(harness, agent.createAgent, {}, async () => {
    control.attach()
    valid = false
    return chat
  })
  try {
    if (!interrupted) {
      expect(await deliverTrigger(host.services, { ...assignment, valid: () => valid })).toBe("blocked")
      expect(calls).toHaveLength(0)
    }
    if (!interrupted) {
      using _landing = spyOn(chat, "deliverHeldMessage").mockRejectedValueOnce(new Error("Lost before landing"))
      await expect(deliverTrigger(host.services, assignment)).rejects.toThrow("Lost before landing")
      expect(await receivedTrigger({ ...host.services, projectionReader: { ...harness.reader } }, assignment)).toBe(false)
      expect((await harness.manager.read(root.sessionId))?.lifecycleState).toBe("active")
    }
    const delivered = await deliverTrigger(host.services, assignment)
    if (interrupted) {
      expect(delivered).toBe("blocked")
      expect(calls).toHaveLength(0)
      return
    }
    expect(delivered).toBe("accepted")
    await parked(1)
    expect((await harness.manager.read(root.sessionId))?.lifecycleState).toBe("active")
    const reader = { ...harness.reader }
    const { entries } = await readSessionMessageEntries(reader, root.conversationId)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.message.producer).toMatchObject({ sessionId: "root", toolUseId: "watch:checks:change" })
    control.vacate()
    expect(await deliverTrigger({ ...host.services, projectionReader: reader }, assignment)).toBe("accepted")
    expect(calls).toHaveLength(1)
    const later = { ...assignment, batchId: "later" }
    const outcome = await deliverTrigger(host.services, later)
    expect(outcome === "accepted").toBe(await receivedTrigger(host.services, later))
    await parked(2)
    expect(await deliverTrigger(host.services, later)).toBe("accepted")
    expect(calls).toHaveLength(2)
  } finally {
    control.vacate()
    await chat.dispose()
    await host.close()
    await harness.close()
  }
})

test.each(["before", "after", "stop before", "interrupt after", "stop during"])("recover a root assignment cut %s the idle commit", async (cut) => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const root = await createRoot(harness.manager)
  const { reader, writer, projectRoot } = harness
  const treeWriter = createConversationTreeWriterController({ ...root, ...projectFolders(projectRoot), store: reader, projectionReader: reader, writer })
  const commit = treeWriter.commitHeldMessage
  treeWriter.commitHeldMessage = async (...args) => {
    if (cut === "stop during") {
      await initial.control({ id: batches[0]!.watchId, action: "stop" })
      return commit(...args)
    }
    if (cut.endsWith("after")) await commit(...args)
    initial.closeAdmission()
    throw new Error("Lost before wake")
  }
  const first = await createStoredChatSession({ ...root, ...harness, seed: async () => {}, overrides: { treeWriter } })
  const control = createChatSessionControl({ store: reader, sessionId: root.sessionId, lane: createOrderedLane(), runner: () => first.chat })
  const host = continuationService(harness, agent.createAgent, {}, async () => { control.attach(); return first.chat })
  const batches: Assignment[] = []
  const watches = (services: typeof host.services) => createWatches({
    reader: services.projectionReader, writer, enabled: () => true, authorized: async () => true, admit: async () => true,
    now: () => 1000, report: async () => {}, notify: async () => {}, observePull: async () => { throw new Error("Unexpected pull") },
    received: (address) => receivedTrigger(services, address),
    deliver: (input) => { batches.push(input); return deliverTrigger(services, input) },
  })
  const initial = watches(host.services)
  try {
    const id = await initial.register("root", "root", { kind: "timer", at: 1000, everySeconds: null }, assignment.text)
    try {
      await initial.wake()
      expect(batches).toHaveLength(1)
      expect(first.calls).toHaveLength(0)
    } finally {
      await initial.dispose()
      control.vacate()
      await first.chat.dispose()
    }
    const recovery = { directories: host.services.directories, reader, writer }
    expect(await recoverProject(recovery, true)).toEqual({ sessionIds: ["root"], degraded: [] })
    const fresh = { ...reader }
    const services = { ...host.services, projectionReader: fresh }
    const batch = batches[0]!
    const received = await receivedTrigger(services, batch)
    const owed = await readOwedWork(fresh, root.sessionId)
    expect({ received, owed: owed?.kind }).toEqual(cut.endsWith("after") ? { received: true, owed: "chat" } : { received: false, owed: undefined })
    const next = await createStoredChatSession({ ...root, ...harness, reader: fresh, seed: async () => {} })
    const reopened = createChatSessionControl({ store: fresh, sessionId: root.sessionId, lane: createOrderedLane(), runner: () => next.chat })
    const restart = continuationService(harness, agent.createAgent, {}, async () => { reopened.attach(); return next.chat })
    const live = { ...restart.services, projectionReader: fresh }
    const resumed = watches(live)
    try {
      if (cut === "stop before") await resumed.control({ id, action: "stop" })
      if (cut === "interrupt after") expect(await interruptOwedWork({ reader: fresh, writer, manager: harness.manager, id: "root", by: "person" })).toBe(true)
      await resumed.wake()
      expect(await resumed.list()).toEqual([])
      if (cut.startsWith("stop") || cut === "interrupt after") {
        expect(await readOwedWork(fresh, root.sessionId)).toBeUndefined()
        expect(next.calls).toHaveLength(0)
        expect(batches).toHaveLength(1)
        return
      }
      if (owed) expect(next.chat.resume({ announce: false, recovery: true })).toBe(true)
      await next.parked(1)
      expect(await deliverTrigger(live, batch)).toBe("accepted")
      expect(next.calls).toHaveLength(1)
      expect(JSON.stringify(next.calls[0])).toContain(assignment.text)
      expect((await readSessionMessageEntries(fresh, root.conversationId)).entries).toHaveLength(1)
      expect(await readOwedWork(fresh, root.sessionId)).toBeUndefined()
    } finally {
      await resumed.dispose()
      reopened.vacate()
      await next.chat.dispose()
      await restart.close()
    }
  } finally { await host.close(); await harness.close() }
})

test("a batch starts one direct child assignment, rechecks authorization at publication and never resumes an interrupt", async () => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const root = await createRoot(harness.manager)
  const parent = continuationParentHost(harness, root.sessionId, root.conversationId, agent.createAgent)
  let valid = true
  const host = continuationService(harness, agent.createAgent, {}, async () => {
    valid = false
    return parent.runner
  })
  try {
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId, availableTools: new Set(["read"]) })
    const result = await harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() }).execute({ persona: "general", prompt: "Inspect.", rationale: TEST_RATIONALE }, context)
    const child: string = JSON.parse(result.content).session_id
    const input = { ...assignment, targetId: child }
    expect(await deliverTrigger(host.services, input)).toBe("busy")
    agent.options[0]!.runtimeSurfaces!.handoff!.onContent({ summary: "Started." })
    agent.results[0]!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await waitForSettled(harness, root.sessionId)
    expect(await deliverTrigger(host.services, { ...input, valid: () => valid })).toBe("blocked")
    expect(runs(harness.store, child)).toHaveLength(1)
    expect(await deliverTrigger(host.services, input)).toBe("accepted")
    expect(await agent.options[1]?.standingBrief?.()).toMatchObject({ text: expect.stringContaining(input.text) })
    const reader = { ...harness.reader }
    expect(await deliverTrigger({ ...host.services, projectionReader: reader }, input)).toBe("accepted")
    const final = { ...input, batchId: "green", final: true }
    expect(await deliverTrigger(host.services, final)).toBe("busy")
    agent.options[1]!.runtimeSurfaces!.handoff!.onContent({ summary: "Still checking." })
    agent.results[1]!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await waitForSettled(harness, root.sessionId)
    expect(await deliverTrigger(host.services, input)).toBe("accepted")
    expect(await deliverTrigger(host.services, final)).toBe("accepted")
    agent.options[2]!.runtimeSurfaces!.handoff!.onContent({ summary: "All checks passed." })
    agent.results[2]!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await waitForSettled(harness, root.sessionId)
    const notices = harness.store.readInFlight(root.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    const reports = notices.map((notice) => notice.payload.text).join("\n")
    expect(reports).toContain("All checks passed.")
    expect(reports).not.toContain("Still checking.")
    expect(await deliverTrigger(host.services, { ...input, batchId: "another" })).toBe("accepted")
    await liveChildRun(harness.reader, child)!.child.interrupt("person")
    expect(await deliverTrigger(host.services, { ...input, batchId: "later" })).toBe("blocked")
    expect(runs(harness.store, child)).toHaveLength(4)
  } finally { await host.close(); await parent.owner.close(); await harness.close() }
})
