import { describe, expect, test } from "bun:test"
import { liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { subagentChildHarnesses, createRoot, waitForSettled, runs, continuationService, heldRunner } from "./_subagent-child-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"
import { publishTestWorkflow, startTestWorkflowMember, succeedTestWorkflowMember } from "../../session/_session-manager-fixtures.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"

const createHarness = subagentChildHarnesses()

describe("new child assignments", () => {
  test("an intermediate handoff stays inspectable without waking its parent or holding its next turn", async () => {
    const runner = heldRunner()
    const harness = createHarness(runner.createAgent)
    try {
      const root = await createRoot(harness.manager)
      const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId })
      const tool = harness.tool(root.sessionId)
      const launch = await tool.execute({ persona: "delegator", prompt: "Inspect.", rationale: TEST_RATIONALE }, context)
      const child: string = JSON.parse(launch.content).session_id
      const finish = async (summary: string) => {
        runner.options.at(-1)!.runtimeSurfaces!.handoff!.onContent({ summary })
        runner.results.at(-1)!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
        await waitForSettled(harness, root.sessionId)
      }
      await finish("Started.")
      const notices = () => harness.store.readInFlight(root.sessionId, QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)
      const initial = notices()
      const pending = harness.backgroundTasks.awaitedTaskCount()
      for (const summary of ["Still checking.", "READY: tests passed.", "DECISION: choose a release."]) {
        const afterRunId = runs(harness.store, child).at(-1)!.childRunId
        const assignment = { afterRunId, message: { text: "Check again." }, quietSuccess: true as const }
        expect(await tool.resume(child, { ...context, assignment })).toMatchObject({ outcome: "ok" })
        await finish(summary)
        expect(runs(harness.store, child).at(-1)?.result).toContain(summary)
        if (summary.startsWith("Still")) {
          expect(notices()).toEqual(initial)
          expect(harness.backgroundTasks.awaitedTaskCount()).toBe(pending)
        } else {
          expect(notices().some((notice) => String(notice.payload.text).includes(summary))).toBe(true)
        }
      }
    } finally { await harness.close() }
  })

  test.each(["person", "parent"])("a new assignment from the %s keeps its own brief through a Resume", async (sender) => {
    const runner = heldRunner()
    const harness = createHarness(runner.createAgent)
    const root = await createRoot(harness.manager)
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId })
    const tool = harness.tool(root.sessionId)
    try {
      const launch = await tool.execute({ persona: "delegator", prompt: "Inspect the parser.", fork: true, rationale: TEST_RATIONALE }, {
        ...context, snapshotConversation: async () => [{ kind: "user", content: "Forked once" }],
      })
      const child: string = JSON.parse(launch.content).session_id
      if (sender === "person") {
        await liveChildRun(harness.reader, child)!.child.interrupt("person")
        expect(await tool.resume(child, context, 2)).toMatchObject({ outcome: "ok" })
      }
      runner.options.at(-1)!.runtimeSurfaces!.handoff!.onContent({ summary: "found it" })
      runner.results.at(-1)!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
      await waitForSettled(harness, root.sessionId)
      const afterRunId = runs(harness.store, child)[0]!.childRunId
      const message = {
        text: "Write the tests.",
        attachments: [{ marker: "example", mediaType: "image/png", data: "BBBB" }],
        ...(sender === "parent" ? { producer: {
          kind: "session" as const, ...root, toolUseId: "follow-up", hop: 1,
          envelope: { name: "Parent", relation: "parent" as const, waits: false, personWords: "Cover the edge case." },
        } } : { submissionIds: ["follow-up"] }),
      }
      expect(await tool.resume(child, { ...context, assignment: { afterRunId, message } })).toMatchObject({ outcome: "ok" })
      expect(runner.options.at(-1)?.maxLLMCalls).toBe(10)
      expect(runs(harness.store, child).at(-1)?.fork).toBe(true)
      for (const phase of ["assignment", "resume"]) {
        if (phase === "resume") expect(await tool.resume(child, context)).toMatchObject({ outcome: "ok" })
        const agent = runner.options.at(-1)!
        const brief = await agent.standingBrief?.()
        expect(brief?.text).toContain(message.text)
        expect(brief?.text).not.toContain("Inspect the parser.")
        expect(brief?.images).toEqual([{ type: "image", mediaType: "image/png", data: "BBBB" }])
        if (sender === "parent") {
          expect(brief?.text).toContain("Cover the edge case.")
          expect(agent.purpose).toMatchObject({ briefedPersonWords: "Cover the edge case." })
        }
        if (agent.conversation.kind !== "durable-tree") throw new Error("Missing history")
        const rows = harness.sessionStore.get(child)?.outputBlocks().filter((block) => block.kind === "userMessage" && block.content === message.text)
        expect(rows).toEqual([expect.objectContaining({
          pending: false,
          ...(sender === "person" ? { submissionIds: ["follow-up"] } : {
            from: { sessionId: root.sessionId, name: "Parent", relation: "parent", personWords: "Cover the edge case." },
          }),
          images: [{ mediaType: "image/png", data: "BBBB" }],
        })])
        expect(agent.lifecycle.inputSource!.drainPending()).toBeNull()
        if (phase === "assignment") {
          expect(agent.conversation.priorMessages.filter((entry) => entry.kind === "user" && Array.isArray(entry.content)
            && entry.content.some((part) => part.type === "text" && part.text === message.text))).toHaveLength(1)
          expect(agent.conversation.priorMessages.filter((entry) => entry.content === "Forked once")).toHaveLength(1)
          await agent.conversation.append({ kind: "user", origin: "human", content: "A later direction." })
          const fresh = await agent.conversation.recordCompaction?.({
            tokensBefore: 100, after: "continue", additions: [{ kind: "user", origin: "system", content: "Fresh context." }], measureTokensAfter: () => 3,
          })
          expect(fresh).toHaveLength(1)
        }
        await liveChildRun(harness.reader, child)!.child.interrupt("person")
      }
    } finally { await harness.close() }
  })

  test.each(["paused", "completed", "completed workflow"])("a new assignment explains why a %s parent cannot host the child", async (status) => {
    const runner = heldRunner()
    const harness = createHarness(runner.createAgent)
    const root = await createRoot(harness.manager)
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId })
    const host = continuationService(harness, runner.createAgent)
    try {
      const launch = async (parent: string, conversationId: string) => {
        const result = await harness.tool(parent).execute({ persona: "delegator", prompt: "Inspect the parser.", rationale: TEST_RATIONALE }, { ...context, conversationId })
        return String(JSON.parse(result.content).session_id)
      }
      const workflow = status === "completed workflow" ? await publishTestWorkflow(harness.manager) : undefined
      const parent = workflow ? await startTestWorkflowMember(harness.manager, harness.store, workflow) : await launch(root.sessionId, root.conversationId)
      const child = await launch(parent, (await harness.manager.read(parent))!.conversationId)
      const finish = async (id: string, index: number) => {
        const control = liveChildRun(harness.reader, id)!
        runner.options[index]!.runtimeSurfaces!.handoff!.onContent({ summary: "done" })
        runner.results[index]!.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
        await control.settled
      }
      await finish(child, runner.options.length - 1)
      if (workflow) await succeedTestWorkflowMember(harness.manager, harness.store, workflow)
      else if (status === "completed") await finish(parent, 0)
      else await liveChildRun(harness.reader, parent)!.child.interrupt("person")
      const assignment = { afterRunId: runs(harness.store, child)[0]!.childRunId, message: { text: "Write tests." } }
      const result = await host.service.resume(child, { assignment })
      expect(result.outcome).toBe("error")
      expect(result.content).toContain(status === "paused" ? `Resume parent '${parent}' first` : "fresh subagent")
    } finally { await host.close(); await harness.close() }
  })
})
