import { describe, it, expect, spyOn } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { Log } from "../../../../src/infra/diagnostics/log"
import type { ConnectionState, StreamPhase } from "../../../../src/infra/substrate/events/output-blocks"
import type { SessionNotice } from "../../../../src/infra/substrate/events/session-notice"
import type { ActiveBackgroundCommandView, StatusView } from "../../../../src/protocol/session/status-protocol-types"
import { createSpinnerStatus, type SpinnerStatusSource } from "../../../../src/tui/components/activity/create-spinner-status"

function statusView(overrides: Partial<StatusView> = {}): StatusView {
  return {
    activity: "idle",
    activityStartedAt: null,
    settledOutputPosition: null,
    connectionState: "connected",
    activeSubagentCount: 0,
    waitingOnBackgroundWork: false,
    replyWaits: [],
    activeBackgroundCommands: [],
    activeForegroundBashToolCallIds: [],
    processorHeldToolCallIds: [],
    startedAt: 0,
    streamingStartedAt: null,
    accumulatedActiveMs: 0,
    compactionStartedAt: null,
    ...overrides,
  }
}

function createDeps(overrides: {
  activity?: StreamPhase | null
  streamingChars?: number
  agentState?: "idle" | "active"
  tick?: number
  compactionStartedAt?: number | null
  terminalWidth?: number
  connectionState?: ConnectionState
  waitingOnBackgroundWork?: boolean
  replyWaits?: readonly { sessionId: string; name: string }[]
  parentSessionId?: string
  activeBackgroundCommands?: readonly ActiveBackgroundCommandView[]
} = {}) {
  const [tick, setTick] = createSignal(overrides.tick ?? 0)
  const [terminalWidth, setTerminalWidth] = createSignal(overrides.terminalWidth ?? 120)
  const [activeBackgroundCommands, setActiveBackgroundCommands] = createSignal(overrides.activeBackgroundCommands ?? [])
  const [waitingOnBackgroundWork, setWaitingOnBackgroundWork] = createSignal(overrides.waitingOnBackgroundWork ?? false)
  const [compactionStartedAt, setCompactionStartedAt] = createSignal<number | null>(overrides.compactionStartedAt ?? null)
  const [notice, setNotice] = createSignal<SessionNotice | null>(null)
  const [connectionState, setConnectionState] = createSignal<ConnectionState>(overrides.connectionState ?? "connected")

  const source: SpinnerStatusSource = {
    status: () => statusView({
      activity: overrides.activity == null ? "idle" : overrides.activity === "tool_executing" ? "executing_tools" : overrides.activity,
      connectionState: connectionState(),
      activeBackgroundCommands: activeBackgroundCommands(),
      replyWaits: overrides.replyWaits ?? [],
    }),
    streamingOutputChars: () => overrides.streamingChars ?? 0,
    sessionId: createSignal<string | undefined>("session-a")[0],
    agentState: createSignal<"idle" | "active">(overrides.agentState ?? "idle")[0],
    waitingOnBackgroundWork,
    parentSessionId: () => overrides.parentSessionId,
    compactionStartedAt,
    notice,
  }

  return { source, terminalWidth, setTerminalWidth, tick, setTick, setActiveBackgroundCommands, setWaitingOnBackgroundWork, setCompactionStartedAt, setNotice, setConnectionState }
}

function segmentTexts(s: { segments: { text: string }[] }): string[] {
  return s.segments.map((seg) => seg.text)
}

// Solid flushes effects on a microtask, so tests that advance through the
// hook's advance/compaction effects await one tick before reading status().
const flush = () => Promise.resolve()

describe("spinner status", () => {
  it("keeps tool execution hidden while the agent is awaiting user input", async () => {
    const deps = createDeps({ activity: "tool_executing", agentState: "idle" })
    const { spinner, dispose } = createRoot((innerDispose) => ({ spinner: createSpinnerStatus(deps), dispose: innerDispose }))
    expect(spinner.status()).toBeNull()
    await flush().then(() => deps.setTick(1)).then(flush)
    expect(spinner.status()).toBeNull()
    dispose()
  })

  it.each(["park", "compaction", "notice", "connecting", "retrying"] as const)(
    "starts Waiting neutral after a 60 s %s hold, then stalls only after 10 s without progress",
    async (hold) => {
      const clock = spyOn(Date, "now").mockReturnValue(0)
      const warn = spyOn(Log.create({ service: "spinner" }), "warn").mockImplementation(() => {})
      const deps = createDeps({ activity: "waiting", agentState: "active" })
      const { spinner, dispose } = createRoot((innerDispose) => ({ spinner: createSpinnerStatus(deps), dispose: innerDispose }))
      const setHeld = (held: boolean) => {
        if (hold === "park") deps.setWaitingOnBackgroundWork(held)
        else if (hold === "compaction") deps.setCompactionStartedAt(held ? 1_000 : null)
        else if (hold === "notice") deps.setNotice(held ? {
          id: "waiting-notice", scope: "provider", presentation: "provider.status_progress", severity: "info",
          title: "Provider busy", message: "Waiting for provider", startedAt: 1_000, updatedAt: 1_000,
        } : null)
        else deps.setConnectionState(held ? hold : "connected")
      }
      try {
        await flush()
        clock.mockReturnValue(1_000)
        setHeld(true)
        await flush()
        clock.mockReturnValue(61_000)
        deps.setTick(1)
        await flush()
        expect(warn.mock.calls.filter(([message]) => message === "spinner status stalled")).toHaveLength(0)

        clock.mockReturnValue(61_001)
        setHeld(false)
        await flush()
        expect(spinner.status()).toMatchObject({ verb: expect.stringContaining("Waiting"), colorMode: "normal", intensity: 0 })

        clock.mockReturnValue(71_000)
        deps.setTick(2)
        await flush()
        expect(spinner.status()).toMatchObject({ colorMode: "normal", intensity: 0 })
        clock.mockReturnValue(71_001)
        deps.setTick(3)
        await flush()
        expect(spinner.status()?.colorMode).toBe("stalled")
        clock.mockReturnValue(81_001)
        deps.setTick(4)
        await flush()
        expect(spinner.status()?.intensity).toBeGreaterThan(0)
      } finally {
        dispose()
        clock.mockRestore()
        warn.mockRestore()
      }
    },
  )

  it("labels a parked runner's reply wait without another session's title", () => {
    createRoot((dispose) => {
      const onParent = createSpinnerStatus(createDeps({ waitingOnBackgroundWork: true, parentSessionId: "parent", replyWaits: [{ sessionId: "parent", name: "Design chat" }] }))
      expect(onParent.status()?.verb).toBe("Waiting on parent")
      const onSibling = createSpinnerStatus(createDeps({ waitingOnBackgroundWork: true, parentSessionId: "parent", replyWaits: [{ sessionId: "sibling", name: "Spec review" }] }))
      expect(onSibling.status()?.verb).toBe("Waiting for message response")
      dispose()
    })
  })

  it("keeps background process status visible while streaming, idle, and parked, then removes it reactively", async () => {
    const command: ActiveBackgroundCommandView = { id: "bg-1", description: "dev server", toolUseId: "tool-1", startedAtMs: 0 }

    for (const state of [
      { activity: "generating" as const, agentState: "active" as const },
      { activity: null, agentState: "idle" as const },
      { activity: null, agentState: "idle" as const, waitingOnBackgroundWork: true },
    ]) {
      const deps = createDeps({ ...state, activeBackgroundCommands: [command] })
      const [lines, setLines] = createSignal(3)
      deps.source.unreadWatchLines = lines
      const { spinner, dispose } = createRoot((innerDispose) => ({ spinner: createSpinnerStatus(deps), dispose: innerDispose }))
      try {
        expect(segmentTexts(spinner.status()!)).toContain("1 background process")
        expect(spinner.status()?.segments[0]).toMatchObject({ action: "watch", text: "Watch · 3 new lines" })

        deps.setActiveBackgroundCommands([])
        setLines(1)
        await flush()
        expect(spinner.status()?.segments.some((segment) => segment.text.includes("background process")) ?? false).toBe(false)
        expect(spinner.status()?.segments[0]).toMatchObject({ action: "watch", text: "Watch · 1 new line" })
        setLines(0)
        expect(spinner.status()?.segments.some((segment) => segment.action === "watch") ?? false).toBe(false)
        if (state.waitingOnBackgroundWork) {
          expect(spinner.status()).toEqual({ verb: "Waiting", segments: [], colorMode: "normal", intensity: 0, indicator: "spinner" })
        }
      } finally { dispose() }
    }
  })

  it("pluralizes and width-budgets background process metadata", () => {
    createRoot((dispose) => {
      const commands: ActiveBackgroundCommandView[] = [
        { id: "bg-1", description: "one", toolUseId: "tool-1", startedAtMs: 0 },
        { id: "bg-2", description: "two", toolUseId: "tool-2", startedAtMs: 0 },
      ]
      try {
        const deps = createDeps({ agentState: "idle", activeBackgroundCommands: commands, terminalWidth: 40 })
        const spinner = createSpinnerStatus(deps)
        expect(segmentTexts(spinner.status()!)).toEqual(["2 background processes"])
        deps.setTerminalWidth(20)
        expect(spinner.status()!.segments).toEqual([])
      } finally { dispose() }
    })
  })

  it("shows compaction status while activity is idle", () => {
    createRoot((dispose) => {
      const startedAt = Date.now() - 90_000
      const deps = createDeps({ activity: null, agentState: "idle", compactionStartedAt: startedAt })
      const spinner = createSpinnerStatus(deps)
      const s = spinner.status()
      expect(s).not.toBeNull()
      expect(s!.verb).toBe("Compacting")
      dispose()
    })
  })

  it("drops token metadata when width is tight", () => {
    createRoot((dispose) => {
      const deps = createDeps({
        activity: "generating",
        agentState: "active",
        streamingChars: 4_000,
      })
      const spinner = createSpinnerStatus(deps)
      expect(segmentTexts(spinner.status()!)).toEqual(["↓ 1.0k tokens"])
      deps.setTerminalWidth(25)
      const s = spinner.status()
      expect(s).not.toBeNull()
      expect(s!.verb).toContain("Generating")
      expect(s!.segments).toEqual([])
      dispose()
    })
  })

  it("shows a disconnected provider and never a reconnecting one", () => {
    const deps = createDeps({ connectionState: "down" })
    const { spinner, dispose } = createRoot((innerDispose) => ({ spinner: createSpinnerStatus(deps), dispose: innerDispose }))
    try {
      expect(spinner.status()).toMatchObject({ verb: "Disconnected", colorMode: "stalled", intensity: 1 })
      deps.setConnectionState("reconnecting")
      expect(spinner.status()).toBeNull()
    } finally { dispose() }
  })

  it("keeps Thinking without stalling while a background subagent runs", async () => {
    const realNow = Date.now
    Date.now = () => 0
    const deps = createDeps({ activity: "thinking", agentState: "active", streamingChars: 0 })
    deps.source.status = () => statusView({ activity: "thinking", activeSubagentCount: 1 })
    try {
      const { spinner, dispose } = createRoot((innerDispose) => ({ spinner: createSpinnerStatus(deps), dispose: innerDispose }))
      expect(spinner.status()?.verb.trim()).toBe("Thinking")
      await flush()
      Date.now = () => 15_000
      deps.setTick(1)
      await flush()
      const s = spinner.status()
      expect(s).not.toBeNull()
      expect(s!.colorMode).not.toBe("stalled")
      expect(s!.verb).toContain("Thinking")
      // After 10s of thinking, should show reassurance segment
      const texts = segmentTexts(s!)
      expect(texts.some((t) => t === "working on it")).toBe(true)
      // Reassurance should be colored
      const reassurance = s!.segments.find((seg) => seg.text === "working on it")
      expect(reassurance?.colored).toBe(true)
      dispose()
    } finally {
      Date.now = realNow
    }
  })

  it("tab switch into an actively-generating session shows its full count once the count arrives", async () => {
    const [foregroundId, setForegroundId] = createSignal("idle-session")
    const [agentState, setAgentState] = createSignal<"idle" | "active">("idle")
    const [activeChars, setActiveChars] = createSignal<number | undefined>(undefined)
    // Status cache reads track the id: switching surfaces a generating session.
    const status = () => statusView({ activity: foregroundId() === "idle-session" ? "idle" : "generating" })
    const { spinner, dispose } = createRoot((innerDispose) => {
      const source: SpinnerStatusSource = {
        status,
        // The switched-to transcript has not read its count yet.
        streamingOutputChars: () => foregroundId() === "idle-session" ? 0 : activeChars(),
        sessionId: foregroundId,
        agentState,
        waitingOnBackgroundWork: createSignal(false)[0],
        parentSessionId: () => undefined,
        compactionStartedAt: createSignal<number | null>(null)[0],
        notice: createSignal<SessionNotice | null>(null)[0],
      }
      return { spinner: createSpinnerStatus({ source, terminalWidth: createSignal(120)[0], tick: createSignal(0)[0] }), dispose: innerDispose }
    })
    expect(spinner.status()).toBeNull()

    // Switch tabs into the active session; the folded reset stamps
    // agentActive=true so the first status() read after the reset is non-null.
    setAgentState("active")
    setForegroundId("active-session")
    await flush()
    const s = spinner.status()
    expect(s).toMatchObject({ verb: expect.stringContaining("Generating"), colorMode: "normal", segments: [] })
    // The count lands after the switch and shows whole, without a ramp.
    setActiveChars(4_000)
    await flush()
    expect(segmentTexts(spinner.status()!)).toEqual(["↓ 1.0k tokens"])
    dispose()
  })

  it("resets the stall-log dedup state on a tab switch (no stale 'stall cleared' for the new session)", async () => {
    // The stall-log dedup state (firedThresholds/maxStallMs) must be
    // session-scoped: the switch reset clears it synchronously, so the new
    // session's first non-stalled sample does NOT trip the cleared branch with
    // session A's stale maxStallMs. Leaving it unreset emits a spurious
    // "spinner status stall cleared" attributed to the wrong session.
    const warn = spyOn(Log.create({ service: "spinner" }), "warn").mockImplementation(() => {})
    const clearedLogs = () => warn.mock.calls.filter(([msg]) => msg === "spinner status stall cleared").length

    const realNow = Date.now
    Date.now = () => 0
    const [foregroundId, setForegroundId] = createSignal("session-a")
    const [tick, setTick] = createSignal(0)
    const [chars, setChars] = createSignal(0)
    try {
      const { spinner, dispose } = createRoot((innerDispose) => {
        const source: SpinnerStatusSource = {
          status: () => statusView({ activity: "generating" }),
          streamingOutputChars: chars,
          sessionId: foregroundId,
          agentState: createSignal<"idle" | "active">("active")[0],
          waitingOnBackgroundWork: createSignal(false)[0],
          parentSessionId: () => undefined,
          compactionStartedAt: createSignal<number | null>(null)[0],
          notice: createSignal<SessionNotice | null>(null)[0],
        }
        return { spinner: createSpinnerStatus({ source, terminalWidth: createSignal(120)[0], tick }), dispose: innerDispose }
      })
      await flush()
      expect(spinner.status()?.colorMode).toBe("normal")

      // Session A stalls past the 10s threshold. This fires "stalled", arms the
      // dedup set, and accumulates maxStallMs.
      Date.now = () => 11_000
      setTick(1)
      await flush()
      expect(spinner.status()?.colorMode).toBe("stalled")
      expect(warn.mock.calls).toEqual([["spinner status stalled", {
        sessionId: "session-a", thresholdMs: 10_000, timeSinceLastToken: 11_000,
      }]])
      expect(clearedLogs()).toBe(0)
      setChars(1)
      await flush()
      expect(warn.mock.calls[1]).toEqual(["spinner status stall cleared", {
        sessionId: "session-a", maxStallMs: 11_000, thresholds: [10_000],
      }])
      Date.now = () => 22_000
      setTick(2)
      await flush()
      expect(warn.mock.calls[2]).toEqual(["spinner status stalled", {
        sessionId: "session-a", thresholdMs: 10_000, timeSinceLastToken: 11_000,
      }])

      // Switch into session B: the reset re-seeds timeSinceLastToken to 0. If the
      // dedup set survived, the cleared branch would fire here for session B.
      setForegroundId("session-b")
      await flush()
      expect(clearedLogs()).toBe(1)
      dispose()
    } finally {
      Date.now = realNow
      warn.mockRestore()
    }
  })
})
