import { describe, expect, it } from "bun:test"

import { formatCostSplit } from "../../../src/protocol/client/format.js"

describe("formatCostSplit", () => {
  it("returns empty when nothing was spent", () => {
    expect(formatCostSplit(0, 0)).toBe("")
  })

  it("rounds sub-cent estimates to cents", () => {
    expect(formatCostSplit(3.7598, 3.75)).toBe("$3.75 · ~$0.01")
  })

  it("shows only billed spend for metered usage", () => {
    expect(formatCostSplit(0.0098, 0.0098)).toBe("$0.01")
  })

  it("leaves out an amount that rounds to no cent", () => {
    expect(formatCostSplit(1.344, 1.34)).toBe("$1.34")
    expect(formatCostSplit(1.243, 0.003)).toBe("~$1.24")
    expect(formatCostSplit(0.004, 0.004)).toBe("")
  })
})
