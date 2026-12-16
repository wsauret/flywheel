import { describe, expect, it, jest } from "bun:test"
import { testRender } from "@opentui/solid"
import { createComponent } from "solid-js/web"
import { TickPoolProvider } from "../../../../../src/tui/context/tick-pool-context.js"
import { Spinner } from "../../../../../src/tui/components/activity/spinner.js"
import {
  advanceAnimation,
  buildStatus,
  initialAnimationState,
  statusEquals,
} from "../../../../../src/tui/components/activity/spinner-status-animation.js"
import type { AnimationState } from "../../../../../src/tui/components/activity/spinner-status-model.js"

it("holds each centered spinner frame for 125 ms and completes a rotation in 500 ms", async () => {
  jest.useFakeTimers()
  try {
    const result = await testRender(() => createComponent(TickPoolProvider, {
      get children() { return createComponent(Spinner, {}) },
    }), { width: 2, height: 1 })
    try {
      // Braille dots 2, 3, 5 and 6 occupy the middle two rows.
      for (const expected of ["⠖", "⠲", "⠴", "⠦"]) {
        await result.renderOnce()
        const frame = result.captureCharFrame().trim()
        expect(frame).toBe(expected)
        expect(Bun.stringWidth(frame)).toBe(1)
        jest.advanceTimersByTime(124)
        await result.renderOnce()
        expect(result.captureCharFrame().trim()).toBe(expected)
        jest.advanceTimersByTime(1)
      }
      await result.renderOnce()
      expect(result.captureCharFrame().trim()).toBe("⠖")
    } finally {
      result.renderer.destroy()
    }
  } finally {
    jest.useRealTimers()
  }
})

const baseLive = {
  terminalWidth: 120,
  compacting: false,
  activeBackgroundProcessCount: 0,
}

describe("initialAnimationState", () => {
  it("seeds a mid-stream tab switch with the current characters and all three clocks", () => {
    const T = 1_000_000
    const s = initialAnimationState(4000, T)
    expect(s.displayedChars).toBe(4000)
    expect(s.lastStreamingChars).toBe(4000)
    expect(s.lastSampledAt).toBe(T)
    expect(s.lastEaseAt).toBe(T)
    expect(s.lastTokenTime).toBe(T)

    // The activation frame snaps the easing clock to now and takes the raw
    // intensity directly, which is still 0 this early in the turn.
    const next = advanceAnimation(s, { activity: "thinking", realChars: 4000, agentActive: true, backgroundWaitActive: false, connectionState: "connected", compacting: false, notice: null }, T + 30)
    expect(next.lastEaseAt).toBe(T + 30)
    expect(next.easedThinkingIntensity).toBe(0)
  })
})

describe("advanceAnimation — thinking lifecycle", () => {
  const thinking = { activity: "thinking" as const, realChars: 0, agentActive: true, backgroundWaitActive: false, connectionState: "connected" as const, compacting: false, notice: null }
  const generating = { ...thinking, activity: "generating" as const }

  it("does not stall during long thinking and shows its duration for five seconds after generation starts", () => {
    const waiting = advanceAnimation(initialAnimationState(0, 0), { ...thinking, activity: "waiting" }, 0)
    const started = advanceAnimation(waiting, thinking, 2_000)
    expect(started.thinkingStartedAt).toBe(2_000)
    const sustained = advanceAnimation(started, thinking, 14_000)
    expect(sustained.timeSinceLastToken).toBe(0)
    expect(buildStatus(sustained, baseLive)?.colorMode).toBe("thinking-long")
    const ended = advanceAnimation(sustained, generating, 15_000)
    expect(ended.thinkingStartedAt).toBeNull()
    expect(ended.completedThinkingMs).toBe(13_000)
    expect(ended.thinkingEndedAt).toBe(15_000)

    const retained = advanceAnimation(ended, generating, 20_000)
    expect(retained.completedThinkingMs).toBe(13_000)
    expect(retained.thinkingEndedAt).toBe(15_000)
    expect(buildStatus(retained, baseLive)?.segments).toEqual([{ text: "thought for 13s", colored: false }])
    const cleared = advanceAnimation(retained, generating, 20_001)
    expect(cleared.completedThinkingMs).toBeNull()
    expect(cleared.thinkingEndedAt).toBeNull()
    expect(buildStatus(cleared, baseLive)?.segments).toEqual([])
  })

  it("discards thinking time when the agent stops and resets streaming progress", () => {
    const started = advanceAnimation(initialAnimationState(200, 0), thinking, 2_000)
    const stopped = advanceAnimation(started, { ...generating, realChars: 4000, agentActive: false }, 10_000)
    expect(stopped.displayActivity).toBeNull()
    expect(stopped.completedThinkingMs).toBeNull()
    expect(stopped.thinkingStartedAt).toBeNull()
    expect(stopped.thinkingEndedAt).toBeNull()
    expect(stopped.displayedChars).toBe(0)
    expect(stopped.lastStreamingChars).toBe(4000)
    expect(stopped.lastTokenTime).toBe(10_000)
    expect(stopped.timeSinceLastToken).toBe(0)
    expect(buildStatus(stopped, baseLive)).toBeNull()
  })
})

describe("advanceAnimation — char smoothing", () => {
  const active = (displayed: number, realChars: number): AnimationState => {
    return advanceAnimation(
      { ...initialAnimationState(displayed, 0), activity: "generating", agentActive: true },
      { activity: "generating", realChars, agentActive: true, backgroundWaitActive: false, connectionState: "connected", compacting: false, notice: null },
      100,
    )
  }

  it("gap 150 -> +23 (max(8, ceil(150*0.15)))", () => {
    expect(active(0, 150).displayedChars).toBe(23)
  })

  it("caps catch-up to 50 characters for a gap of 500", () => {
    expect(active(0, 500).displayedChars).toBe(50)
  })

  it("never exceeds realChars", () => {
    expect(active(0, 2).displayedChars).toBe(2)
  })

  it("realChars below displayed snaps down", () => {
    expect(active(100, 40).displayedChars).toBe(40)
  })
})

describe("advanceAnimation — stall tracking", () => {
  const generating = { activity: "generating" as const, realChars: 100, agentActive: true, backgroundWaitActive: false, connectionState: "connected" as const, compacting: false, notice: null }

  it("shows stall intensity and tokens until new characters restart smoothed progress", () => {
    const stream = { ...generating, realChars: 4000 }
    const start = advanceAnimation(initialAnimationState(4000, 0), stream, 0)
    const stalled = advanceAnimation(start, stream, 11_000)
    expect(stalled.timeSinceLastToken).toBe(11_000)
    expect(stalled.easedStallIntensity).toBeGreaterThan(0)
    expect(buildStatus(stalled, { ...baseLive, activeBackgroundProcessCount: 1 })).toMatchObject({
      colorMode: "stalled",
      intensity: stalled.easedStallIntensity,
      segments: [
        { text: "1 background process", colored: false, action: "background" },
        { text: "↓ 1.0k tokens", colored: false },
      ],
    })
    const resumed = advanceAnimation(stalled, { ...stream, realChars: 4050 }, 11_001)
    expect(resumed.timeSinceLastToken).toBe(0)
    expect(resumed.displayedChars).toBe(4003)
    expect(resumed.lastStreamingChars).toBe(4050)
    expect(resumed.lastTokenTime).toBe(11_001)
  })

  it("starts a new raw activity neutral after generating has stalled", () => {
    let state = advanceAnimation(initialAnimationState(100, 0), generating, 0)
    for (let now = 20_000; now <= 30_000; now += 200) state = advanceAnimation(state, generating, now)
    expect(buildStatus(state, baseLive)).toMatchObject({ colorMode: "stalled", intensity: 1 })

    const waiting = { ...generating, activity: "waiting" as const }
    state = advanceAnimation(state, waiting, 30_001)
    expect(state.timeSinceLastToken).toBe(0)
    expect(state.lastTokenTime).toBe(30_001)
    expect(state.easedStallIntensity).toBe(0)
    expect(buildStatus(state, baseLive)).toMatchObject({ colorMode: "normal", intensity: 0 })
    state = advanceAnimation(state, waiting, 30_501)
    expect(buildStatus(state, baseLive)).toMatchObject({ verb: expect.stringContaining("Waiting"), colorMode: "normal", intensity: 0 })
    state = advanceAnimation(state, waiting, 40_001)
    expect(buildStatus(state, baseLive)?.colorMode).toBe("stalled")
  })
})

describe("advanceAnimation — idle-to-active transition", () => {
  it("starts a new turn after a long idle gap without a stall or stale colors", () => {
    const idle: AnimationState = {
      ...initialAnimationState(0, 0),
      easedStallIntensity: 1,
      easedThinkingIntensity: 1,
    }
    const sent = advanceAnimation(
      idle,
      { activity: "waiting", realChars: 0, agentActive: true, backgroundWaitActive: false, connectionState: "connected", compacting: false, notice: null },
      301_000,
    )
    expect(sent.timeSinceLastToken).toBe(0)
    expect(sent.lastTokenTime).toBe(301_000)
    expect(sent.easedStallIntensity).toBe(0)
    expect(sent.easedThinkingIntensity).toBe(0)
  })
})

describe("advanceAnimation easing clock", () => {
  const stalledInput = { activity: "generating" as const, realChars: 0, agentActive: true, backgroundWaitActive: false, connectionState: "connected" as const, compacting: false, notice: null }
  const stalled = (lastEaseAt: number): AnimationState => ({
    ...initialAnimationState(0, 0),
    activity: "generating",
    agentActive: true,
    lastTokenTime: -1_000_000,
    lastEaseAt,
  })

  it("rapid sub-50ms advances do not advance lastEaseAt; cumulative 50ms applies one step", () => {
    const a = advanceAnimation(stalled(0), stalledInput, 20)
    expect(a.lastEaseAt).toBe(0)
    expect(a.easedStallIntensity).toBe(0)
    const b = advanceAnimation(a, stalledInput, 40)
    expect(b.lastEaseAt).toBe(0)
    const c = advanceAnimation(b, stalledInput, 50)
    expect(c.lastEaseAt).toBe(50)
    expect(c.easedStallIntensity).toBeCloseTo(0.1)
  })

  it("dt is capped at 200; a >200ms gap snaps lastEaseAt to nowMs to avoid catch-up bursts", () => {
    const delayed = advanceAnimation(stalled(0), stalledInput, 5_000)
    expect(delayed.lastEaseAt).toBe(5_000)
    expect(delayed.easedStallIntensity).toBeCloseTo(0.3439)
  })
})

describe("buildStatus — connection precedence", () => {
  it("down -> Disconnected stalled intensity 1", () => {
    const s = { ...initialAnimationState(0, 0), connectionState: "down" as const }
    const status = buildStatus(s, baseLive)
    expect(status).toEqual({ verb: "Disconnected", segments: [], colorMode: "stalled", intensity: 1, indicator: "spinner" })
  })

  it("reconnecting between runners names no verb", () => {
    const s = { ...initialAnimationState(0, 0), connectionState: "reconnecting" as const }
    const status = buildStatus(s, baseLive)
    expect(status).toBeNull()
  })

  it("retrying and connecting show distinct statuses", () => {
    const retrying = buildStatus({ ...initialAnimationState(0, 0), connectionState: "retrying" as const }, baseLive)
    const connecting = buildStatus({ ...initialAnimationState(0, 0), connectionState: "connecting" as const }, baseLive)
    expect(retrying).toMatchObject({ verb: "Retrying", colorMode: "stalled", segments: [] })
    expect(connecting).toMatchObject({ verb: "Connecting", colorMode: "normal", segments: [] })
  })
})

describe("buildStatus — compaction and idle", () => {
  it("compacting with inactive agent -> Compacting verb, no segments", () => {
    const s = { ...initialAnimationState(0, 0), agentActive: false }
    const status = buildStatus(s, { ...baseLive, compacting: true })
    expect(status!.verb).toBe("Compacting")
    expect(status!.segments).toEqual([])
  })

  it("tool execution with inactive agent returns null", () => {
    const now = 9_000
    const realChars = 4_000
    const state = advanceAnimation(
      initialAnimationState(realChars, 0),
      { activity: "tool_executing", realChars, agentActive: false, backgroundWaitActive: false, connectionState: "connected", compacting: false, notice: null },
      now,
    )

    expect(buildStatus(state, baseLive)).toBeNull()
  })
})

describe("buildStatus — background processes", () => {
  it("adds persistent process metadata to active, idle, and parked status without changing Waiting precedence", () => {
    const active = { ...initialAnimationState(0, 0), agentActive: true, activity: "generating" as const }
    const idle = { ...initialAnimationState(0, 0), agentActive: false }
    const parked = { ...idle, backgroundWaitActive: true }
    const live = { ...baseLive, activeBackgroundProcessCount: 2 }

    expect(buildStatus(idle, baseLive)).toBeNull()
    const processes = [{ text: "2 background processes", colored: false, action: "background" as const }]
    expect(buildStatus(active, live)?.segments).toEqual(processes)
    expect(buildStatus(idle, live)).toMatchObject({ verb: expect.stringContaining("Idle"), indicator: "circle", segments: processes })
    expect(buildStatus(parked, baseLive)).toEqual({ verb: "Waiting", segments: [], colorMode: "normal", intensity: 0, indicator: "spinner" })
    expect(buildStatus(parked, live)).toMatchObject({ verb: "Waiting", indicator: "spinner", segments: processes })
  })

  it("names the session a parked wait is for in place of Waiting, and keeps its processes", () => {
    const parked = { ...initialAnimationState(0, 0), backgroundWaitActive: true }
    expect(buildStatus(parked, { ...baseLive, waitingOn: "Waiting on parent" })).toEqual({ verb: "Waiting on parent", segments: [], colorMode: "normal", intensity: 0, indicator: "spinner" })
    expect(buildStatus(parked, { ...baseLive, waitingOn: "Waiting on Spec review", activeBackgroundProcessCount: 1 })).toMatchObject({
      verb: "Waiting on Spec review", segments: [{ text: "1 background process", colored: false, action: "background" }],
    })
    // A turn that runs again shows its own activity, not the wait.
    expect(buildStatus({ ...initialAnimationState(0, 0), agentActive: true, activity: "generating" }, { ...baseLive, waitingOn: "Waiting on parent" })!.verb).toBe("Generating")
  })
})

describe("buildStatus — normal and thinking", () => {
  it("idle token metadata appears only after output has accumulated; waiting is visible", () => {
    const idle = buildStatus({ ...initialAnimationState(0, 0), agentActive: true, activity: null }, baseLive)
    const midTurn = buildStatus({ ...initialAnimationState(0, 0), agentActive: true, activity: null, displayedChars: 4000 }, baseLive)
    const waiting = buildStatus({ ...initialAnimationState(0, 0), agentActive: true, activity: "waiting", displayedChars: 4000 }, baseLive)
    expect(idle).toMatchObject({ verb: expect.stringContaining("Idle"), indicator: "circle", segments: [] })
    expect(midTurn).toMatchObject({ verb: expect.stringContaining("Idle"), indicator: "circle" })
    expect(midTurn!.segments.map((seg) => seg.text)).toEqual(["↓ 1.0k tokens"])
    expect(waiting).toMatchObject({ verb: expect.stringContaining("Waiting"), indicator: "spinner" })
    expect(waiting!.segments.map((seg) => seg.text)).toEqual(["↑ 1.0k tokens"])
  })

  it("thinking for over a minute with no streamed progress shows elapsed time before colored reassurance", () => {
    const thinking = { activity: "thinking" as const, realChars: 0, agentActive: true, backgroundWaitActive: false, connectionState: "connected" as const, compacting: false, notice: null }
    const start = advanceAnimation(initialAnimationState(0, 0), thinking, 0)
    const sustained = advanceAnimation(start, thinking, 61_000)
    expect(sustained.timeSinceLastToken).toBe(0)
    const status = buildStatus(sustained, { ...baseLive, activeBackgroundProcessCount: 2 })
    expect(status?.segments).toEqual([
      { text: "2 background processes", colored: false, action: "background" },
      { text: "for 1m 1s", colored: false },
      { text: "almost there", colored: true },
    ])
  })

  it("thinking with streamed progress keeps token metadata", () => {
    const thinking = {
      ...initialAnimationState(0, 0),
      agentActive: true,
      activity: "thinking" as const,
      thinkingStartedAt: 0,
      displayedChars: 4,
    }

    expect(buildStatus({ ...thinking, lastSampledAt: 9_999 }, baseLive)!.segments.map((seg) => seg.text)).toEqual(["↓ 1 tokens"])
    expect(buildStatus({ ...thinking, lastSampledAt: 10_000 }, baseLive)!.segments.map((seg) => seg.text)).toEqual(["for 10s", "↓ 1 tokens", "working on it"])
  })

  it("narrow thinking status keeps elapsed time before token metadata", () => {
    const status = buildStatus({
      ...initialAnimationState(0, 0),
      agentActive: true,
      activity: "thinking",
      thinkingStartedAt: 0,
      lastSampledAt: 61_000,
      displayedChars: 4000,
    }, { ...baseLive, terminalWidth: 25 })

    expect(status!.segments.map((seg) => seg.text)).toEqual(["for 1m 1s"])
  })

  it("completedThinkingMs shows 'thought for' only from 2 seconds onward", () => {
    const base = {
      ...initialAnimationState(0, 0),
      agentActive: true,
      activity: "generating" as const,
    }

    const exactThreshold = buildStatus({ ...base, completedThinkingMs: 2_000 }, baseLive)
    expect(exactThreshold?.segments).toEqual([{ text: "thought for 2s", colored: false }])

    const justUnderThreshold = buildStatus({ ...base, completedThinkingMs: 1_999 }, baseLive)
    expect(justUnderThreshold?.segments).toEqual([])
  })

})

describe("buildStatus — width budget", () => {
  const generating = {
    ...initialAnimationState(0, 0),
    agentActive: true,
    activity: "generating" as const,
    displayedChars: 15_600,
  }

  it("drops the generation token count only below its exact width", () => {
    const fitting = buildStatus(generating, { ...baseLive, terminalWidth: 29 })
    expect(fitting).toMatchObject({ verb: "Generating", colorMode: "normal" })
    expect(fitting?.segments).toEqual([{ text: "↓ 3.9k tokens", colored: false }])
    expect(buildStatus(generating, { ...baseLive, terminalWidth: 28 })?.segments).toEqual([])
  })
})

describe("statusEquals", () => {
  const a = { verb: "Generating", segments: [{ text: "2s", colored: false }], colorMode: "normal" as const, intensity: 0, indicator: "spinner" as const }

  it("null vs non-null is not equal", () => {
    expect(statusEquals(null, a)).toBe(false)
  })

  it("equal when verb/colorMode/intensity/segments match", () => {
    expect(statusEquals(a, { ...a, segments: [{ text: "2s", colored: false }] })).toBe(true)
  })

  it("strict intensity comparison (no epsilon)", () => {
    expect(statusEquals(a, { ...a, intensity: 0.0001 })).toBe(false)
  })

  it("differing segment text is not equal", () => {
    expect(statusEquals(a, { ...a, segments: [{ text: "3s", colored: false }] })).toBe(false)
  })

  it("differing segment colored flag is not equal", () => {
    expect(statusEquals(a, { ...a, segments: [{ text: "2s", colored: true }] })).toBe(false)
  })

  it("differing indicator is not equal", () => {
    expect(statusEquals(a, { ...a, indicator: "circle" })).toBe(false)
  })
})
