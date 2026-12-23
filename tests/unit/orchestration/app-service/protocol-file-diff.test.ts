import { describe, expect, it } from "bun:test"
import type { AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { hydrateDerivedOutputBlockBody } from "../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"

describe("bounded file diff protocol", () => {
  it("serves a complete interrupted file proposal as its cold-history body", async () => {
    const proposedDiff = { files: [{ id: "file", path: "src/new.ts", action: "add" as const, hunks: [] }] }
    const source: AnyBlock = {
      kind: "tool", id: "write-1", name: "write", action: "file_write", presentation: { name: "Write", detail: "src/new.ts" },
      status: "interrupted", timestamp: 1, fileChangeKind: "create", proposedDiff,
    }

    expect(await hydrateDerivedOutputBlockBody(indexOutputBlocks([source]), { blockId: "tool:write-1" }))
      .toEqual({ blockId: "tool:write-1", proposedDiff })
  })
})
