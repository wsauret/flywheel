import { expect, test } from "bun:test"
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js"
import { composeModuleHosts } from "../../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import { handleChatMutation } from "../../../../../src/orchestration/app-service/mutations/chat-mutations.js"
import { createRuntimeSupervisor } from "../../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types.js"
import { bindSessionStops } from "../../../../../src/orchestration/session/control/module-session-operations.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, supervisorBaseDeps } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../../session/_session-manager-fixtures.js"
import { createRoot, heldRunner, runs, subagentChildHarnesses } from "./_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()
const NOTHING_STOPPED = { ok: false, error: "Flywheel found no running work to stop here. It may have ended already." } as const

/** The person's Stop as a client sends it, over live subagent runs. */
async function stops() {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  const context = createSupervisorTestContext()
  const kept = new Set<string>()
  const base = supervisorBaseDeps(context, harness.sessionStore, { reader: harness.reader })
  const supervisor = createRuntimeSupervisor({
    ...base,
    manager: harness.manager,
    keeper: { ...base.keeper, terminate: (sessionId, toolUseId) => kept.delete(`${sessionId}/${toolUseId}`) },
    sessionStops: bindSessionStops({
      hosts: composeModuleHosts([]), modules: NO_MODULE_SERVICES, reader: harness.reader, projectionReader: harness.reader, writer: harness.writer,
      ...projectFolders(harness.projectRoot), read: harness.manager.read, deliverNotification: async () => false,
    }),
  })
  /** Launches a subagent from `parent` and answers its session and its run's own background registry. */
  const launch = async (parent: { sessionId: string; conversationId: string }, toolUseId: string) => {
    const tasks = runner.options.at(-1)?.runtimeSurfaces?.background?.tasks
    const launched = await harness.tool(parent.sessionId, { agentRegistry: repoDefinitions().personas(), ...(tasks ? { backgroundTasks: tasks } : {}) }).execute(
      { persona: "general", prompt: "Inspect the assignment.", rationale: TEST_RATIONALE },
      makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot, conversationId: parent.conversationId, toolUseId, availableTools: new Set(["read"]) }),
    )
    const sessionId: string = JSON.parse(launched.content).session_id
    return { sessionId, conversationId: runs(harness.store, sessionId).at(-1)!.conversationId!, tasks: runner.options.at(-1)!.runtimeSurfaces!.background!.tasks }
  }
  return {
    harness, launch, kept,
    stop: (sessionId: string, toolUseId: string) => handleChatMutation({ type: "background.terminate", sessionId, toolUseId }, { supervisor }),
    async close() {
      await supervisor.disposeAll()
      await harness.close()
      await disposeSupervisorTestContext(context)
    },
  }
}

test.each(["a chat", "a subagent", "a workflow agent"] as const)("a person's Stop ends the background command of a subagent of %s, whose agent gets the notice of the Stop", async (parentKind) => {
  const { harness, launch, stop, close } = await stops()
  const done = Promise.withResolvers<BackgroundWorkResult>()
  const end = () => done.resolve({ status: "failed", content: "Background command ended by signal SIGTERM", exit: { signal: "SIGTERM" } })
  try {
    const root = await createRoot(harness.manager)
    const parent = parentKind === "a chat" ? root
      : parentKind === "a subagent" ? await launch(root, "launch-parent")
      : await publishTestWorkflow(harness.manager).then(async (workflowId) => ({ sessionId: await startTestWorkflowMember(harness.manager, harness.store, workflowId), conversationId: `${workflowId}-conversation` }))
    const child = await launch(parent, "launch-child")
    const stoppedBy: string[] = []
    child.tasks.track({
      done: done.promise,
      meta: { id: "server", type: "background_command", description: "bun run serve", toolUseId: "serve-call", notificationKey: "command:server" },
      kill: { run: (source) => { stoppedBy.push(source) } },
    })

    expect(await stop(child.sessionId, "serve-call")).toEqual({ ok: true, sessionId: child.sessionId })
    expect(stoppedBy).toEqual(["user"])
    // The command still ends, so a second Stop finds the first one under way.
    expect(await stop(child.sessionId, "serve-call")).toEqual({ ok: true, sessionId: child.sessionId })
    expect(stoppedBy).toEqual(["user"])

    end()
    await done.promise
    await Bun.sleep(1)
    const notices = await harness.reader.readInFlight(child.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
    expect(notices.map(({ key }) => key)).toEqual(["command:server"])
    expect(JSON.stringify(notices)).toContain("A person stopped this work with Stop.")
    expect(await stop(child.sessionId, "serve-call")).toEqual(NOTHING_STOPPED)
  } finally {
    end()
    await close()
  }
})

test("a Stop that no runner, live subagent, or kept command answers is refused", async () => {
  const { harness, launch, kept, stop, close } = await stops()
  try {
    const root = await createRoot(harness.manager)
    expect(await stop(root.sessionId, "serve-call")).toEqual(NOTHING_STOPPED)

    const child = await launch(root, "launch-child")
    expect(await stop(child.sessionId, "another-call")).toEqual(NOTHING_STOPPED)

    // A planned replacement ended the subagent's host, and the keeper holds its command until the subagent resumes.
    await harness.backgroundTasks.terminateAll()
    kept.add(`${child.sessionId}/serve-call`)
    expect(await stop(child.sessionId, "serve-call")).toEqual({ ok: true, sessionId: child.sessionId })
    expect(await stop(child.sessionId, "serve-call")).toEqual(NOTHING_STOPPED)
  } finally { await close() }
})
