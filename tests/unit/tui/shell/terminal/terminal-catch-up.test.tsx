import { expect, it } from "bun:test"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { sessionDomainCursor } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { terminals, waitUntil } from "./_terminal-shell-fixtures.js"

const mount = terminals()

it("shows the catch-up that the runtime publishes in the chat in front, and Ctrl+X dismisses it with the draft untouched", async () => {
  const t = await mount(({ alpha }) => {
    const blocks: AnyBlock[] = [{ kind: "text", id: "reply", content: "The last reply.", timestamp: 1 }]
    const history = { ...indexOutputBlocks(blocks), consistencyToken: "c" }
    alpha.queries.outputRange = ({ request }) => hydrateDerivedOutputRange(history, request)
    alpha.queries.outputWindow = async ({ request }) => ({ range: await hydrateDerivedOutputRange(history, request.range), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 })
    alpha.queries.catchUpSnapshot = () => ({ snapshotPosition: 0, view: null })
    alpha.mutations["catch-up.dismiss"] = async () => ({ ok: true })
  })
  await waitUntil(t, "The last reply.")
  t.alpha.publish({
    cursor: sessionDomainCursor("catch-up", "same"),
    payload: { kind: "catch-up.changed", view: { id: "c1", since: Date.now(), anchor: { entryId: "reply", at: 1 }, content: { headline: "All is live.", needsYou: [], done: [], open: [] } } },
  })
  await waitUntil(t, "All is live.")
  t.mockInput.pressKey("x", { ctrl: true })
  await t.settle()
  expect(t.screen()).not.toContain("All is live.")
  expect(t.screen()).toContain("The last reply.")
  expect(t.screen()).toContain("alpha draft")
  expect(t.alpha.commands).toContainEqual({ type: "catch-up.dismiss", sessionId: "same", id: "c1" })
})
