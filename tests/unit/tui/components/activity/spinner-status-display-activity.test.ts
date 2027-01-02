import { describe, expect, it } from "bun:test"
import {
  advanceAnimation,
  buildStatus,
  initialAnimationState,
} from "../../../../../src/tui/components/activity/spinner-status-animation.js"

const baseLive = {
  terminalWidth: 120,
  compacting: false,
}

const connected = "connected" as const

describe("spinner display activity smoothing", () => {
  it("holds a brief phase switch until it is confirmed and the current label has dwelled, except the first delta of a response", () => {
    for (const [shown, next] of [["thinking", "tool_executing"], ["waiting", "tool_executing"], ["thinking", "generating"], ["generating", "thinking"]] as const) {
      const first = advanceAnimation(initialAnimationState(0, 0), { activity: shown, realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 0)
      expect(first.displayActivity).toBe(shown)

      const candidate = advanceAnimation(first, { activity: next, realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 100)
      expect(candidate.displayActivity).toBe(shown)
      expect(candidate.candidateActivity).toBe(next)
      // A switch that goes back before it is confirmed never shows.
      const back = advanceAnimation(candidate, { activity: shown, realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 200)
      expect(back.displayActivity).toBe(shown)
      expect(back.candidateActivity).toBeNull()

      const promoted = advanceAnimation(candidate, { activity: next, realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 400)
      expect(promoted.displayActivity).toBe(next)
      expect(promoted.candidateActivity).toBeNull()
    }
    for (const before of ["waiting", "tool_executing"] as const) {
      const shown = advanceAnimation(initialAnimationState(0, 0), { activity: before, realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 0)
      const responding = advanceAnimation(shown, { activity: "thinking", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 100)
      expect(buildStatus(responding, baseLive)?.verb).toContain("Thinking")
    }
  })

  it("promotes generating immediately when new stream bytes arrive", () => {
    const thinking = advanceAnimation(initialAnimationState(0, 0), { activity: "thinking", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 0)
    const generating = advanceAnimation(thinking, { activity: "generating", realChars: 12, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 100)

    expect(generating.displayActivity).toBe("generating")
    expect(buildStatus(generating, baseLive)?.verb).toContain("Generating")
  })

  it("keeps generating while smoothed tokens are still increasing after the raw phase clears", () => {
    const generating = advanceAnimation(initialAnimationState(0, 0), { activity: "generating", realChars: 500, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 0)
    const catchingUp = advanceAnimation(generating, { activity: null, realChars: 500, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 250)

    expect(generating.displayedChars).toBe(0)
    expect(catchingUp.displayedChars).toBe(50)
    expect(catchingUp.displayActivity).toBe("generating")
    expect(buildStatus(catchingUp, baseLive)?.verb).toContain("Generating")

    let idle = catchingUp
    while (idle.displayedChars < 500) {
      const before = idle.displayedChars
      idle = advanceAnimation(idle, { activity: null, realChars: 500, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, idle.lastSampledAt + 50)
      expect(idle.displayedChars).toBeGreaterThan(before)
    }
    idle = advanceAnimation(idle, { activity: null, realChars: 500, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, idle.lastSampledAt + 50)

    expect(idle.displayActivity).toBeNull()
    expect(buildStatus(idle, baseLive)?.verb).toContain("Idle")
  })

  it("anchors noisy switches with a hard max lag from the first mismatch", () => {
    let s = advanceAnimation(initialAnimationState(0, 0), { activity: "thinking", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 0)
    s = advanceAnimation(s, { activity: "tool_executing", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 100)
    s = advanceAnimation(s, { activity: "waiting", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 200)
    s = advanceAnimation(s, { activity: "tool_executing", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 300)
    s = advanceAnimation(s, { activity: "waiting", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 450)
    expect(s.displayActivity).toBe("thinking")

    s = advanceAnimation(s, { activity: "tool_executing", realChars: 0, agentActive: true, backgroundWaitActive: false, compacting: false, notice: null, connectionState: connected }, 600)
    expect(s.displayActivity).toBe("tool_executing")
    expect(s.mismatchSince).toBeNull()
  })
})
