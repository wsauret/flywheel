import { expect, test } from "bun:test"
import { createConversationTreeProjection } from "../../../../../src/orchestration/session/conversation/conversation-projection.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { completedRunner, createRoot, subagentChildHarnesses } from "./_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()

test("a settled child releases the conversation tree its execution held", async () => {
  const harness = createHarness(completedRunner([]))
  const publish = harness.authority.publish
  const released = Promise.withResolvers<boolean>()
  harness.authority.publish = async (input) => {
    const execution = await publish(input)
    return {
      ...execution,
      async settle() {
        const tree = createConversationTreeProjection(harness.reader, input.childConversationId)
        await execution.settle()
        released.resolve(createConversationTreeProjection(harness.reader, input.childConversationId) !== tree)
      },
    }
  }
  try {
    const { sessionId, conversationId } = await createRoot(harness.manager)
    await harness.tool(sessionId).execute(
      { persona: "delegator", rationale: TEST_RATIONALE, prompt: "Complete the child" },
      makeContext({ conversationId }),
    )
    expect(await released.promise).toBe(true)
  } finally {
    await harness.close()
  }
})
