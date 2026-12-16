import { describe, expect, test } from "bun:test"

import type { SessionRuntimeFact } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-types"
import { extractToolContentFact } from "../../../../../src/infra/substrate/runtime-facts/tool-content-extraction"

const LARGE_TEXT = "captured tool output line\n".repeat(200)

describe("extractToolContentFact", () => {
  test("identical texts in two fields share one content row", () => {
    const fact: SessionRuntimeFact = {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: {
        toolUseId: "t1",
        outcome: "ok",
        content: LARGE_TEXT,
        details: { displayContent: LARGE_TEXT },
        parentToolUseId: "parent-1",
      },
    }

    const { fact: stored, contentRows } = extractToolContentFact(fact)
    expect(contentRows).toHaveLength(1)
    expect(contentRows?.[0]?.content).toBe(LARGE_TEXT)
    const reference = { sha256: contentRows?.[0]?.sha256 }
    expect(stored.payload).toMatchObject({ content: reference, details: { displayContent: reference } })
  })
})
