import { afterEach, describe, expect, test } from "bun:test"
import { createListSessionsTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/list-sessions"
import { createMessageSessionTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/message-session"
import { registerLiveSessionControl, registerLiveWorkflowControl } from "../../../../../../src/orchestration/session/control/live-session-control"
import { workflowParentBinding } from "../../../../../helpers/workflow-parent"
import { cleanupTmpRoot, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember, succeedTestWorkflowMember } from "../../_session-manager-fixtures"
import { workflowAggregateId } from "../../../../../../src/workflows/run/run-facts"
import { factsRead } from "../../../../../helpers/state-requests"
import { context, project } from "./_session-messaging-fixtures.js"

afterEach(() => {
  cleanupTmpRoot()
})

describe("list_sessions", () => {
  test("workflow listing and repeated delivery advance without membership or history scans", async () => {
    const { root, store, manager, reader, messaging, counter } = project()
    const parent = await manager.createChat({ name: "Root" })
    const caller = await publishTestSubagent(manager, root, "caller", parent)
    const workflows: string[] = []
    for (const size of [3, 30]) {
      while (workflows.length < size) {
        workflows.push(await publishTestWorkflow(manager, { name: `Build ${workflows.length}`, launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: "fixture-workflow", parentSessionId: parent }) }))
      }
      const workflow = workflows[0]!
      for (let index = 0; index < size; index += 1) {
        store.append({ aggregateId: workflowAggregateId(workflow), sessionId: workflow, timestamp: index, type: "workflow.run.cut.updated", version: 1, actor: "flywheel", payload: { cut: index % 2 === 0 ? { by: "person", timestamp: index } : null } })
      }
      await messaging.list(caller)
      counter.take()
      expect((await messaging.list(caller)).filter((row) => row.target === "workflow")).toHaveLength(size)
      const listingRequests = counter.take()

      const unregister = registerLiveWorkflowControl(reader, { kind: "workflow", workflowId: workflow, handBackMember: async (continueMember) => continueMember(), memberHost: async () => undefined, state: async () => "running", deliver: async (_input, decide) => decide("running"), notify: async () => false })
      try {
        const tool = createMessageSessionTool(messaging)
        expect((await tool.execute({ target: "workflow", to: workflow, text: `Warm ${size}` }, context(parent, `warm-${size}`))).outcome).toBe("ok")
        for (let index = 0; index < 2; index += 1) {
          counter.take()
          const result = await tool.execute({ target: "workflow", to: workflow, text: `Direction ${size} ${index}` }, context(parent, `delivery-${size}-${index}`))
          expect(result.outcome).toBe("ok")
          expect(factsRead(counter.take())).toBe(0)
        }
      } finally {
        unregister()
      }
      expect(listingRequests.length).toBeLessThanOrEqual(8)
    }
  })

  test("a subagent lists its parent and its siblings", async () => {
    const { root, manager, messaging } = project()
    const parent = await manager.createChat({ name: "Root" })
    const child = await publishTestSubagent(manager, root, "child-a", parent)
    const sibling = await publishTestSubagent(manager, root, "child-b", parent)
    const result = await createListSessionsTool(messaging).execute({}, context(child, "list-1"))
    expect(result.content).toContain(`- ${parent} | session | chat | parent | closed | Root`)
    expect(result.content).toContain(`- ${sibling} | session | subagent | sibling |`)
    expect(result.content).not.toContain(`- ${child} |`)
  })

  test("only the launching chat discovers a completed workflow agent as a source, not a message target", async () => {
    const { store, manager, messaging, reader } = project()
    const parent = await manager.createChat({ name: "Root" })
    const other = await manager.createChat({ name: "Other" })
    const workflow = await publishTestWorkflow(manager, { launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: "fixture-workflow", parentSessionId: parent }) })
    const member = await startTestWorkflowMember(manager, store, workflow)
    const list = async (caller: string) => (await createListSessionsTool(messaging).execute({}, { ...context(caller, "list-1"), projectionReader: reader })).content
    expect(await list(parent)).not.toContain(member)
    await succeedTestWorkflowMember(manager, store, workflow)
    const listed = await list(parent)
    expect(listed).toContain(`workflow_agent_session_id: ${member}`)
    expect(listed).not.toContain(`- ${member} | session`)
    expect(await list(other)).not.toContain(member)
  })

  test("a workflow step lists the parent chat and its siblings", async () => {
    const { root, store, manager, messaging } = project()
    const parent = await manager.createChat({ name: "Root" })
    const workflow = await publishTestWorkflow(manager, { name: "Build", launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: "fixture-workflow", parentSessionId: parent }) })
    const member = await startTestWorkflowMember(manager, store, workflow)
    const sibling = await publishTestSubagent(manager, root, "helper", parent)
    const result = await createListSessionsTool(messaging).execute({}, context(member, "list-1"))
    expect(result.content).toContain(`- ${parent} | session | chat | parent |`)
    expect(result.content).toContain(`- ${sibling} | session | subagent | sibling |`)
    expect(result.content).toContain(`- ${workflow} | workflow | workflow | chat ${parent}`)
  })

  test("a live chat of this project is listed as other; a live session of another project never is", async () => {
    const here = project()
    const elsewhere = project()
    const caller = await here.manager.createChat({ name: "Here" })
    const neighbour = await here.manager.createChat({ name: "Neighbour" })
    const foreign = await elsewhere.manager.createChat({ name: "Elsewhere" })
    const live = (reader: typeof here.reader, sessionId: string) => registerLiveSessionControl(reader, {
      sessionId,
      state: async () => "idle",
      deliver: async (_input, decide) => decide("idle"),
      notify: async () => false,
    })
    const unregister = [live(here.reader, neighbour), live(elsewhere.reader, foreign)]
    try {
      const result = await createListSessionsTool(here.messaging).execute({}, context(caller, "list-1"))
      expect(result.content).toContain(`- ${neighbour} | session | chat | other | idle | Neighbour`)
      expect(result.content).not.toContain(foreign)
    } finally {
      for (const off of unregister) off()
    }
  })
})
