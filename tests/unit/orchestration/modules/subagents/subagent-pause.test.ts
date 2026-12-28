import { expect, test } from "bun:test"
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
import { continuationParentHost, continuationService, createRoot, heldRunner, runs, subagentChildHarnesses } from "./_subagent-child-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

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
