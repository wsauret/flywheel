import { describe, expect, it } from "bun:test"
import {
  diffLabels,
  formatCompactTimeAgo,
  parseSessionIdQuery,
} from "../../../../../src/tui/modals/session-picker/picker-helpers.js"

describe("picker helpers", () => {
  it("formats compact time ago labels with coarse thresholds", () => {
    const now = 1_000_000_000
    expect(formatCompactTimeAgo(now, now - 30_000)).toBe("1m")
    expect(formatCompactTimeAgo(now, now - 3 * 24 * 60 * 60_000)).toBe("3d")
    expect(formatCompactTimeAgo(now, now - 14 * 24 * 60 * 60_000)).toBe("2w")
    expect(formatCompactTimeAgo(now, now - 150 * 24 * 60 * 60_000)).toBe("5mo")
  })

  it("parses only exact known session ids from queries", () => {
    const knownIds = new Set(["session-123"])
    expect(parseSessionIdQuery("  session-123  ", knownIds)).toBe("session-123")
    expect(parseSessionIdQuery("session", knownIds)).toBeNull()
    expect(parseSessionIdQuery("session-999", knownIds)).toBeNull()
  })

  it("omits zero counts from preview readings", () => {
    expect(diffLabels({ added: 0, modified: 0, removed: 0 })).toEqual([])
    expect(diffLabels({ added: 1, modified: 2, removed: 3 })).toEqual([
      { text: "+1", tone: "success" }, { text: "~2", tone: "warning" }, { text: "-3", tone: "error" },
    ])
  })
})
