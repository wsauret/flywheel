import { describe, expect, it } from "bun:test"

import type { TurnParkedContext } from "../../../../../src/infra/substrate/events/agent-loop-events.js"
import { createEmit, EventBus } from "../../../../../src/infra/substrate/events/event-bus.js"
import { FLYWHEEL_EVENT_TYPES, type FlywheelEvent } from "../../../../../src/infra/substrate/events/events.js"
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js"
import { createRunnerBusBridge } from "../../../../../src/orchestration/agent-runtime/runner/bus-bridge.js"

function harness(isLive?: () => boolean) {
  const bus = new EventBus()
  const emit = createEmit(bus)
  const events: FlywheelEvent[] = []
  bus.subscribeToTypes(FLYWHEEL_EVENT_TYPES, (e) => events.push(e), { delivery: "direct", deliveryClass: "critical", label: "runner-bus-bridge-test" })
  const bridge = createRunnerBusBridge({ emit, sessionId: "s1", isLive })
  return { bridge, events }
}

function parkedContext(overrides: Partial<TurnParkedContext> = {}): TurnParkedContext {
  return {
    handoffWritten: false,
    turnCount: 0,
    activeBackgroundCount: 0,
    parkedOnBackgroundWork: false,
    waitRequested: false,
    userResumeRequired: false,
    park: "idle",
    ...overrides,
  }
}

describe("createRunnerBusBridge", () => {
  it("forwards model and lifecycle events in turn order with the configured session id", () => {
    const { bridge, events } = harness()
    const start = { origin: "user", reason: "queued_input" } as const
    const parked = parkedContext({ handoffWritten: true, turnCount: 2, activeBackgroundCount: 1, park: "waiting_on_work" })
    const completed = createRuntimeEvent("model.text.completed", { type: "model.text.completed" })
    bridge.lifecycle.onLogicalTurnStarted(start)
    bridge.onEvent(completed)
    bridge.lifecycle.onTurnParked(parked)
    bridge.lifecycle.onTurnResumed()
    expect(events).toEqual([
      expect.objectContaining({ type: "agent.logical_turn.started", sessionId: "s1", data: start, timestamp: expect.any(Number) }),
      expect.objectContaining({ type: "model.text.completed", sessionId: "s1", data: completed.data }),
      expect.objectContaining({ type: "agent.turn.parked", sessionId: "s1", data: parked, timestamp: expect.any(Number) }),
      expect.objectContaining({ type: "agent.turn.resumed", sessionId: "s1", data: {} }),
    ])
    expect(events.some((event) => "ctx" in event)).toBe(false)
  })

  it("suppresses events from stale runners and checks liveness on each call", () => {
    let live = false
    const { bridge, events } = harness(() => live)
    bridge.onEvent(createRuntimeEvent("model.text.completed", { type: "model.text.completed" }))
    bridge.lifecycle.onTurnParked(parkedContext())
    bridge.lifecycle.onTurnResumed()
    bridge.lifecycle.onLogicalTurnStarted({ origin: "user", reason: "queued_input" })
    expect(events).toEqual([])
    live = true
    bridge.lifecycle.onTurnParked(parkedContext())
    live = false
    bridge.lifecycle.onTurnResumed()
    expect(events.map(({ type }) => type)).toEqual(["agent.turn.parked"])
  })
})
