import { describe, expect, it } from "bun:test"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js"
import { createMemoryStore, initialFacts, recordProposal, testHost } from "./host-test-support.js"

// A later step shows the file edits of an earlier attempt from every
// conversation that the attempt's tool calls ran in. The host names them from
// its own committed facts.
describe("workflow host attempt conversations", () => {
  it("names the first conversation of an attempt that a recorded run resumed after a context overflow", async () => {
    // A run of encoding 7 or earlier paused at a context overflow and cleared
    // the attempt's conversation, so its Resume opened a second one. From
    // encoding 8 the overflow fails the step, but stored runs keep the pause.
    const store = createMemoryStore(initialFacts())
    await recordProposal(store, { type: "START" })
    const attemptId = replayWorkflowControl(store.events).attempts[0]!.id
    await recordProposal(store, { type: "ATTEMPT_STARTED", attemptId, conversationId: "conversation-before-overflow" })
    await recordProposal(store, {
      type: "ATTEMPT_FAILED",
      failure: { attemptId, kind: "context_overflow", reason: "too large", conversationId: "conversation-before-overflow" },
    }, 7)
    expect(replayWorkflowControl(store.events)).toMatchObject({ status: "paused", attempts: [{ state: { _tag: "pending" }, conversationId: null }] })

    let named: readonly string[] = []
    const resumed = testHost(store, {
      startMode: "operator_resume",
      conversationId: () => "conversation-after-overflow",
      attemptRunner: {
        run: async (input, active) => {
          named = await active.conversationsOf(input.attemptId)
          return { kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, handoff: { summary: "resumed" }, reassessment: null }
        },
      },
    })
    try {
      expect((await resumed.run()).kind).toBe("completed")
      expect(named).toEqual(["conversation-before-overflow", "conversation-after-overflow"])
    } finally {
      await resumed.dispose()
    }
  })
})
