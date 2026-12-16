/** The byte budget of one hydrated range: which records it keeps, and that it
 *  builds no record past the read-ahead batch that crosses the budget. */

import { describe, expect, it } from "bun:test"
import { projectRecordsWithinRangeBudget } from "../../../../../../src/orchestration/app-service/projections/output/output-range-budget.js"
import { hydrateDerivedOutputRange } from "../../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import type { OutputRangeAnchor } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { Schema } from "effect"
import { HydratedOutputRangeSchema, OutputRangeRequestSchema } from "../../../../../../src/protocol/transcript/transcript-protocol-schemas.js"

interface Raw {
  readonly id: string
  readonly bytes: number
}

function raws(...bytes: readonly number[]): Raw[] {
  return bytes.map((size, index) => ({ id: `raw-${index}`, bytes: size }))
}

async function budgeted(records: readonly Raw[], maxBytes: number, fromTail = false) {
  const projected: string[] = []
  const kept = await projectRecordsWithinRangeBudget({
    records,
    maxBytes,
    fromTail,
    minRecords: 1,
    project: (record: Raw) => {
      projected.push(record.id)
      return { id: record.id, bytes: record.bytes }
    },
    measure: (record) => record.bytes,
  })
  return { kept: kept.map((record) => record.id), projected }
}

describe("the byte budget of one hydrated range", () => {
  it("returns the whole surviving visible interval before soft block and byte budgets", async () => {
    const blocks = Array.from({ length: 12 }, (_, i) => ({ kind: "text" as const, id: `e:${i}`, content: "x".repeat(100), timestamp: 0 }))
    const history = { ...indexOutputBlocks(blocks), consistencyToken: "current" }
    for (const [maxBlocks, maxBytes, end] of [[1, 100_000, 7], [10, 1, 7], [10, 100_000, 11]] as const) {
      const request = Schema.decodeUnknownSync(OutputRangeRequestSchema)({
        anchor: { kind: "residentSpan", blockIds: ["text:e:3", "text:removed-middle", "text:e:7", "text:removed-end"], candidates: ["text:e:2"] },
        maxBlocks, maxBytes,
      })
      const range = Schema.decodeUnknownSync(HydratedOutputRangeSchema)(await hydrateDerivedOutputRange(history, request))
      if (range.kind !== "ok") throw new Error("expected protected range")
      expect(range.window).toMatchObject({ startBlockIndex: 3, endBlockIndex: end })
      expect(range.blocks).toEqual(blocks.slice(3, end + 1))
      expect(range.membership).toEqual([
        { blockId: "text:e:3", index: 3 }, { blockId: "text:removed-middle", index: null },
        { blockId: "text:e:7", index: 7 }, { blockId: "text:removed-end", index: null }, { blockId: "text:e:2", index: 2 },
      ])
    }
  })

  it("projects no record past the read-ahead batch that crosses the budget", async () => {
    const { kept, projected } = await budgeted(raws(...Array.from({ length: 100 }, () => 1)), 40)

    expect(kept).toEqual(Array.from({ length: 40 }, (_, index) => `raw-${index}`))
    // Batches of 16 and then 32 records reach the record that crosses the
    // budget; the 52 records behind that batch are never projected.
    expect(projected).toEqual(Array.from({ length: 48 }, (_, index) => `raw-${index}`))
  })

  it("spends the budget from the tail for a backwards anchor and returns the records in order", async () => {
    const { kept, projected } = await budgeted(raws(10, 10, 10, 10), 25, true)

    expect(kept).toEqual(["raw-2", "raw-3"])
    expect(projected).toEqual(["raw-3", "raw-2", "raw-1", "raw-0"])
  })

  it("a one-byte budget keeps the tail or the anchor and its nearest neighbor in the requested direction", async () => {
    const blocks = Array.from({ length: 5 }, (_, i) => ({ kind: "text" as const, id: String(i), content: "text", timestamp: 0 }))
    const history = { ...indexOutputBlocks(blocks), consistencyToken: "current" }
    const read = async (anchor: OutputRangeAnchor) => {
      const range = await hydrateDerivedOutputRange(history, { anchor, maxBlocks: 5, maxBytes: 1 })
      if (range.kind !== "ok") throw new Error("expected hydrated output")
      return range.blocks
    }
    expect(await read({ kind: "tail" })).toEqual(blocks.slice(4, 5))
    expect(await read({ kind: "beforeBlock", blockId: "text:2" })).toEqual(blocks.slice(1, 3))
    expect(await read({ kind: "afterBlock", blockId: "text:2" })).toEqual(blocks.slice(2, 4))
    expect(await read({ kind: "beforeBlock", blockId: "text:0" })).toEqual(blocks.slice(0, 1))
  })
})
