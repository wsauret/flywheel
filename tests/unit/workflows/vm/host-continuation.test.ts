import { describe, expect, it } from "bun:test"
import {
  createMemoryStore,
  initialFacts,
  sequentialWorkflow,
  testHost,
  workflow as singleWorkflow,
} from "./host-test-support.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"

const retry = { max: 2, stuck: true }
const [work, review] = sequentialWorkflow.phases

describe("workflow VM host phases in order", () => {
  // An overflowed conversation outgrew the context, so its agent continues
  // in a fresh one; a failed agent continues in its own.
  it.each([["context_overflow", false], ["fatal", true]] as const)("reopens %s in a new attempt, reusing the conversation: %p", async (kind, sameConversation) => {
    const store = createMemoryStore(initialFacts(singleWorkflow))
    const starts: Array<{ attemptId: string; conversationId: string }> = []
    const first = testHost(store, { conversationId: (input) => `conversation-${input?.attemptId}`, attemptRunner: {
      run: async (input, active) => {
        starts.push({ attemptId: input.attemptId, conversationId: active.conversationId })
        return { kind, attemptId: input.attemptId, conversationId: active.conversationId, reason: "failed" }
      },
    } })
    try {
      expect((await first.run()).kind).toBe("failed")
    } finally {
      await first.dispose()
    }
    const second = testHost(store, { startMode: "operator_resume", conversationId: (input) => `conversation-${input?.attemptId}`, attemptRunner: {
      run: async (input, active) => {
        starts.push({ attemptId: input.attemptId, conversationId: active.conversationId })
        return { kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, handoff: { summary: "fixed" }, reassessment: null }
      },
    } })
    try {
      expect((await second.run()).kind).toBe("completed")
      expect(starts).toHaveLength(2)
      expect(starts[1]?.attemptId).not.toBe(starts[0]?.attemptId)
      expect(starts[1]?.conversationId === starts[0]?.conversationId).toBe(sameConversation)
    } finally { await second.dispose() }
  })

  it("preserves retry conversation order and completes once after retries of original and repeated phases", async () => {
    const failures = new Set([0, 2, 5])
    const expected = ["work", "work", "work-2", "work-2", "review", "review-2", "review-2"]
    const workflow = loadedWorkflow({
      ...sequentialWorkflow,
      phases: [
        { ...work, retry },
        { phase: "work-2", runs: "work", name: "Work again", writes: [], retry },
        { ...review, retry },
        { phase: "review-2", runs: "review", name: "Review again", writes: [], retry },
      ],
    })
    const store = createMemoryStore(initialFacts(workflow))
    const calls: string[] = []
    const workAttempts: string[] = []
    let workConversations: readonly string[] = []
    const host = testHost(store, {
      workflow,
      conversationId: (input) => `conversation-${input?.attemptId}`,
      attemptRunner: {
        run: async (input, active) => {
          expect(store.events.some(({ type }) => type === "workflow.completed")).toBe(false)
          const call = calls.length
          calls.push(input.definitionId)
          if (input.definitionId === "work") workAttempts.push(input.attemptId)
          if (input.definitionId === "review") workConversations = await active.conversationsOf(workAttempts.at(-1)!)
          if (failures.has(call)) {
            return { kind: "handoff", attemptId: input.attemptId, conversationId: active.conversationId, reason: "Missing required evidence" }
          }
          return {
            kind: "success", attemptId: input.attemptId, conversationId: active.conversationId,
            handoff: { summary: input.definitionId }, reassessment: null,
          }
        },
      },
    })
    try {
      const result = await host.run()
      expect(calls).toEqual(expected)
      expect(workAttempts).toHaveLength(2)
      expect(workConversations).toEqual(workAttempts.map((attemptId) => `conversation-${attemptId}`))
      expect(result.kind).toBe("completed")
      expect(result.view?.attempts.map(({ definitionId, status }) => ({ definitionId, status }))).toEqual(
        expected.map((definitionId, index) => ({ definitionId, status: failures.has(index) ? "failed" : "completed" })),
      )
      expect(store.events.filter(({ type }) => type === "workflow.completed")).toHaveLength(1)
    } finally {
      await host.dispose()
    }
  })
})
