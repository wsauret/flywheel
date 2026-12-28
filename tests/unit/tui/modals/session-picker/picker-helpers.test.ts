import { describe, expect, it } from "bun:test"
import { RGBA } from "@opentui/core"
import {
  buildDiffStatChunks,
  formatCompactTimeAgo,
  parseSessionIdQuery,
  timeAgoColumnWidth,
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

  it("returns the widest compact time label length", () => {
    expect(timeAgoColumnWidth(["1m", "12mo", "5mo"])).toBe(4)
  })

  it("omits counts for missing and all-zero diffs", () => {
    const colors = {
      success: RGBA.fromHex("#00ff00"),
      warning: RGBA.fromHex("#ffff00"),
      error: RGBA.fromHex("#ff0000"),
      muted: RGBA.fromHex("#888888"),
    }

    const zeroed = buildDiffStatChunks(undefined, colors)
    expect(zeroed).toEqual([])
    expect(buildDiffStatChunks({ added: 0, modified: 0, removed: 0 }, colors)).toEqual(zeroed)
  })
})
