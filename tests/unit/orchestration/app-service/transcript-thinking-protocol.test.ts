import { expect, it } from "bun:test"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { indexOutputBlocks } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { hydrateDerivedOutputRange } from "../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { applyOutputDelta, buildBlockIndex } from "../../../../src/protocol/client/chat/transcript/transcript-delta.js"

const settled: AnyBlock = { kind: "thinking", id: "t-1", content: "an earlier thought", status: "completed", timestamp: 1, completedAt: 2 }
const streaming: AnyBlock = { kind: "thinking", id: "t-2", content: "the model is still", status: "streaming", timestamp: 3 }

it("hides settled thoughts but keeps the streaming text for the next live append", async () => {
  const history = { ...indexOutputBlocks([settled, streaming]), consistencyToken: "sequence:v1" }
  const range = await hydrateDerivedOutputRange(history, { anchor: { kind: "tail" }, maxBlocks: 10, maxBytes: 32_768, includeThinkingContent: false })
  if (range.kind !== "ok") throw new Error("expected a tail range")
  expect(range.blocks).toMatchObject([
    { kind: "thinking", id: "t-1", content: "" },
    { kind: "thinking", id: "t-2", content: "the model is still" },
  ])
  const view = { blocks: [...range.blocks], streamingToolText: {} }
  const applied = applyOutputDelta(view, {
    blocks: [{ kind: "append-content", index: 1, blockId: "thinking:t-2", contentOffset: "the model is still".length, text: " thinking" }],
  }, buildBlockIndex(view.blocks), 0)
  expect(applied).toBe(true)
  expect(view.blocks[1]).toMatchObject({ content: "the model is still thinking" })
})
