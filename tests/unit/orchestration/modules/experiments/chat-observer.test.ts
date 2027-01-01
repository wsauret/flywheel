import { emptySegmentAnalysis } from "../../../../../src/orchestration/modules/experiments/state/result-analysis.js"
import { describe, expect, it, spyOn } from "bun:test"

import { createEmit, EventBus } from "../../../../../src/infra/substrate/events/event-bus.ts"
import type { ToolCallEventData } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-payload-types.ts"
import { createModuleChatObservers } from "../../../../../src/orchestration/chat/lifecycle/module-observers.ts"
import type { ModuleChatObserverContext } from "../../../../../src/orchestration/module-contract/module-seams.ts"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { SHIPPED_MODULES } from "../../../../../scripts/shipped-modules.js"
import { createStoredChatSession, createTestChatSessionDeps } from "../../chat/_chat-session-agent-runtime-fixtures.ts"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.ts"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.ts"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.ts"
import { temporaryDirectories } from "../../../../helpers/directories.ts"
import { createExperimentChatObserver } from "../../../../../src/orchestration/modules/experiments/chat-observer.ts"
import { experimentsModule } from "../../../../../src/orchestration/modules/experiments.ts"
import { createExperimentProjection, type ExperimentSnapshot } from "../../../../../src/orchestration/modules/experiments/state/projection.js"
import type { ExperimentFact } from "../../../../../src/orchestration/modules/experiments/state/facts.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

function snapshot(overrides: Partial<ExperimentSnapshot> = {}): ExperimentSnapshot {
  return {
    mode: { active: true, workDir: "/repo" },
    worktrees: [],
    pendingWorktree: null,
    configuration: {
      segment: 0,
      name: "speed",
      metricName: "time",
      metricUnit: "ms",
      direction: "lower",
      measureCommand: "./.experiment/measure.sh",
      checksCommand: null,
      workDir: "/repo",
      maxIterations: null,
      protectedPaths: [],
      sealedPaths: [],
    },
    segments: [],
    runs: [],
    currentSegment: 0,
    secondaryMetrics: [],
    resumedTurns: 0,
    analysis: emptySegmentAnalysis(0, "lower"),
    protectedPaths: [],
    sealedPaths: [],
    initializedSinceStart: true, guardRevision: 2,
    ...overrides,
  }
}

const runToolUse: ToolCallEventData["tool_use"] = { id: "run-1", name: "run_experiment", input: {} }

interface HarnessState {
  snapshot: ExperimentSnapshot
  interruption?: string
}

/** `replay` and `interruption` answer the current values of `state`, which a test replaces as a settlement would. */
function harness(initial = snapshot()) {
  const state: HarnessState = { snapshot: initial }
  const facts: ExperimentFact[] = []
  const silent: string[] = []
  const visible: string[] = []
  const observer = createExperimentChatObserver({
    active: () => state.snapshot.mode.active,
    replay: async () => state.snapshot,
    pendingResult: async () => undefined,
    interruption: async () => state.interruption,
    record: async (fact) => { facts.push(fact) },
    enqueueSilentSystem: (message) => { silent.push(message) },
    showSystemMessage: (message) => { visible.push(message) },
  })
  return {
    observer,
    state,
    facts,
    silent,
    visible,
  }
}

describe("experiment chat observer", () => {
  it("continues only a turn that called run_experiment", async () => {
    const h = harness()

    await h.observer.onTurnComplete("turn_end")
    expect(h.facts).toEqual([])

    h.observer.onToolInput(runToolUse)
    await h.observer.onTurnComplete("turn_end")
    expect(h.facts.map((fact) => fact.type)).toEqual(["experiment.resumed"])
    expect(h.facts[0]?.payload).toEqual({ turn: 1, reason: "turn_end" })
    expect(h.silent).toHaveLength(1)
    expect(h.silent[0]).toContain("<experiment_resume>")
    expect(h.silent[0]).toContain("Run the next iteration now.")
    expect(h.silent[0]).toContain("screen it with your proxy if you use one")

    await h.observer.onTurnComplete("turn_end")
    expect(h.facts).toHaveLength(1)
  })

  it("ignores inactive state and stops on each durable guard", async () => {
    const cases: Array<{ state: ExperimentSnapshot; reason: string }> = [
      { state: snapshot({ resumedTurns: 200 }), reason: "Experiment auto-resume limit reached (200 turns)" },
      {
        state: snapshot({
          runs: Array.from({ length: 21 }, (_, run) => ({
            run: run + 1,
            segment: 0,
            commit: "-------",
            metric: 10,
            metrics: {},
            status: "discard" as const,
            description: "failed",
            timestamp: run,
            confidence: null,
            durationMs: null,
          })),
        }),
        reason: "Experiment loop stopped: 21 runs in a row without a kept change (21 measured, 0 with no result).",
      },
      {
        state: snapshot({
          configuration: { ...snapshot().configuration!, maxIterations: 1 },
          runs: [{ run: 1, segment: 0, commit: "abc1234", metric: 9, metrics: {}, status: "keep", description: "kept", timestamp: 1, confidence: null, durationMs: null }],
        }),
        reason: "Maximum experiments reached (1). The experiment loop is done.",
      },
    ]

    for (const item of cases) {
      const h = harness(item.state)
      h.observer.onToolInput(runToolUse)
      await h.observer.onTurnComplete("turn_end")
      expect(h.facts.map((fact) => fact.type)).toEqual(["experiment.mode.changed"])
      expect(h.facts[0]?.payload).toEqual({ active: false, workDir: item.state.mode.workDir })
      expect(h.visible).toEqual([item.reason])
      expect(h.silent).toEqual([])
    }

    const inactive = harness(snapshot({ mode: { active: false, workDir: "/repo" } }))
    inactive.observer.onToolInput(runToolUse)
    await inactive.observer.onTurnComplete("turn_end")
    expect(inactive.facts).toEqual([])
  })

  // PI-AGENT-122: only the person discards interrupted work, so another turn could only be refused.
  it("says that an operation was interrupted instead of resuming, and resumes once it is discarded", async () => {
    const h = harness()
    h.state.interruption = "Experiment work was interrupted."
    h.observer.onToolInput(runToolUse)
    await h.observer.onTurnComplete("turn_end")
    expect([h.facts, h.silent, h.visible]).toEqual([[], [], ["Experiment work was interrupted."]])

    h.state.interruption = undefined
    h.observer.onToolInput(runToolUse)
    await h.observer.onTurnComplete("turn_end")
    expect(h.facts.map((fact) => fact.type)).toEqual(["experiment.resumed"])
    expect(h.silent).toHaveLength(1)
    expect(h.visible).toHaveLength(1)
  })

  // After a crash the agent can settle for log_experiment, which the interrupted operation refuses, or call no tool.
  it("says once that an operation was interrupted when the turn did not call run_experiment", async () => {
    const h = harness()
    h.state.interruption = "Experiment work was interrupted."
    h.observer.onToolInput({ id: "log-1", name: "log_experiment", input: {} })
    await h.observer.onTurnComplete("turn_end")
    expect([h.facts, h.silent, h.visible]).toEqual([[], [], ["Experiment work was interrupted."]])

    h.observer.onToolInput(runToolUse)
    await h.observer.onTurnComplete("turn_end")
    await h.observer.onTurnComplete("turn_end")
    expect([h.facts, h.silent, h.visible]).toEqual([[], [], ["Experiment work was interrupted."]])

    // The person discards it, which stops the loop, and a later loop is interrupted again.
    h.state.interruption = undefined
    h.state.snapshot = snapshot({ mode: { active: false, workDir: null } })
    await h.observer.onTurnComplete("turn_end")
    h.state.interruption = "Experiment work was interrupted."
    h.state.snapshot = snapshot()
    await h.observer.onTurnComplete("turn_end")
    expect(h.visible).toEqual(["Experiment work was interrupted.", "Experiment work was interrupted."])
  })

  it("shows once why log_experiment stopped the loop in this turn, and starts no work", async () => {
    using clock = spyOn(Date, "now").mockReturnValue(1_000)
    const h = harness()
    h.observer.onToolInput(runToolUse)
    const last = { run: 1, segment: 0, commit: "abc1234", metric: 9, metrics: {}, status: "discard" as const, theme: "cache", description: "slower", timestamp: 2_000, confidence: null, durationMs: null }
    h.state.snapshot = snapshot({ mode: { active: false, workDir: null }, configuration: { ...snapshot().configuration!, maxIterations: 1 }, runs: [last] })
    clock.mockReturnValue(last.timestamp)
    await h.observer.onTurnComplete("turn_end")
    expect(h.visible).toEqual(["Maximum experiments reached (1). The experiment loop is done."])

    // A later turn whose run_experiment the stopped loop refuses settled nothing.
    h.observer.onToolInput(runToolUse)
    await h.observer.onTurnComplete("turn_end")
    expect(h.visible).toHaveLength(1)
    expect(h.facts).toEqual([])
    expect(h.silent).toEqual([])
  })

  it("contributes the run record to a reset only while the loop is active, and writes nothing", async () => {
    const run = { run: 1, segment: 0, commit: "abc1234", metric: 9, metrics: {}, status: "keep" as const, theme: "cache", description: "faster", timestamp: 1, confidence: null, durationMs: null }
    const h = harness(snapshot({ runs: [run] }))
    expect(await h.observer.resetContribution()).toContain("| 1 | cache | keep | 9 |")
    h.state.snapshot = snapshot({ runs: [run], mode: { active: false, workDir: "/repo" } })
    expect(await h.observer.resetContribution()).toBeUndefined()
    expect([h.facts, h.silent, h.visible]).toEqual([[], [], []])
  })
})

/** The chat observer seam as a chat builds it: the shipped catalog, with the
 *  experiments observer counting the tool inputs that reach it. */
function chatSeam(options: { readonly experiments: boolean }) {
  const toolInputs: string[] = []
  const catalog = SHIPPED_MODULES.map((module) => module.id !== "experiments" ? module : {
    ...module,
    observers: module.observers.map((entry) => ({
      ...entry,
      observer: (context: ModuleChatObserverContext) => {
        const observer = entry.observer(context)
        return { ...observer, onToolInput: (toolUse: ToolCallEventData["tool_use"]) => { toolInputs.push(toolUse.id); observer.onToolInput?.(toolUse) } }
      },
    })),
  })
  const composition = composeFirstPartyModules(catalog, options.experiments ? [] : ["experiments"])
  const deps = createTestChatSessionDeps({ sessionId: "experiment-seam", createAgent: () => { throw new Error("the seam starts no runner") } })
  const bus = new EventBus()
  const subscribed: string[] = []
  const observers = createModuleChatObservers(() => composition, {
    sessionId: deps.sessionId, eventStore: deps.infra.eventStore, projectionReader: deps.infra.eventStore,
    writer: deps.infra.sessionEventWriter, enqueueSilentSystem: () => {}, showSystemMessage: () => {},
  }, {
    subscribeToType(type, listener, subscription) {
      subscribed.push(type)
      return bus.subscribeToType(type, listener, subscription)
    },
  })
  return { bus, emit: createEmit(bus), observers, subscribed, toolInputs }
}

describe("experiment chat observer seam", () => {
  const temporary = temporaryDirectories()

  it("checks a restored hold only once the request has opened an active loop, even without tool input", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("experiment-recovery-"))))
    try {
      const sessionId = "experiment-recovery"
      const reader = asAsyncEventReadSurface(store)
      const visible: string[] = []
      const deps = createTestChatSessionDeps({ sessionId, createAgent: () => { throw new Error("no runner") } })
      const observer = experimentsModule.observers[0].observer({
        sessionId, eventStore: reader, projectionReader: reader, writer: deps.infra.sessionEventWriter,
        enqueueSilentSystem: () => { throw new Error("no continuation") },
        showSystemMessage: (message) => visible.push(message),
      })
      using holds = spyOn(reader, "readInFlight")
      using pages = spyOn(reader, "readPage")
      await observer.onTurnComplete("turn_end")
      expect(pages).not.toHaveBeenCalled()
      expect(holds).not.toHaveBeenCalled()

      store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active: true, workDir: "/repo" } })
      store.putInFlight(sessionId, "experiment.operation", "run", { state: "running" })
      await createExperimentProjection(reader, sessionId).replay()
      await observer.onTurnComplete("turn_end")
      expect(visible).toEqual([expect.stringContaining("Experiment work was interrupted")])
      await observer.onTurnComplete("turn_end")
      expect(visible).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it("A compaction of a waiting chat opens its fresh context with the run record and leaves the chat waiting", async () => {
    const projectRoot = temporary("experiment-reset-")
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
    const sessionId = "experiment-reset"
    const facts: ExperimentFact[] = [
      { type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active: true, workDir: "/repo" } },
      { type: "experiment.initialized", version: 1, actor: "flywheel", payload: snapshot().configuration! },
      { type: "experiment.run.recorded", version: 1, actor: "flywheel", payload: { run: 1, segment: 0, commit: "abc1234", metric: 9, metrics: {}, status: "keep", theme: "cache", description: "cache rows", confidence: null, durationMs: null } },
    ]
    for (const fact of facts) store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, ...fact })
    // The hold that run_experiment leaves until log_experiment settles its result.
    store.putInFlight(sessionId, "experiment.operation", "run", { state: "pending", result: { status: "measurement_failed", metrics: {}, durationMs: 5, measuredTree: "tree", resultTree: "tree" } })
    const { chat, calls, parked } = await createStoredChatSession({
      sessionId, conversationId: "experiment-reset-conversation", projectRoot,
      reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store),
      seed: async (tree) => {
        await tree.appendMessage({ kind: "user", content: "optimize it", origin: "human" })
        await tree.appendMessage({ kind: "assistant", content: "One run is done." })
      },
      overrides: { moduleSelection: () => composeFirstPartyModules(SHIPPED_MODULES.filter((module) => module.id === "experiments" || module.id === "bash")) },
    })
    try {
      expect(await chat.compact()).toBe(true)
      await parked(1)
      await Bun.sleep(20)
      // Only the save round ran.
      expect(calls).toHaveLength(1)

      await chat.send("go on")
      await parked(2)
      expect(calls).toHaveLength(2)
      expect(calls[1]?.[0]).toMatchObject({ kind: "user", origin: "system", content: expect.stringMatching(/The measurement failed, so log it with status crash\.[^]*\| 1 \| cache \| keep \| 9 \|/) })
    } finally {
      await chat.dispose()
      store.close()
    }
  })

  it("A completed tool input reaches the experiments observer once; 500 text deltas in the same turn reach it zero times", async () => {
    const seam = chatSeam({ experiments: true })
    expect(seam.subscribed).toEqual(["tool.input.completed"])

    for (let index = 0; index < 250; index++) {
      seam.emit("model.content.delta", { sessionId: "experiment-seam", data: { delta: { type: "text_delta", text: "x" }, block_key: "answer" } })
    }
    seam.emit("tool.input.completed", { sessionId: "experiment-seam", data: { tool_use: runToolUse } })
    seam.emit("tool.input.completed", { sessionId: "experiment-seam", data: { tool_use: { id: "nested-1", name: "run_experiment", input: {} }, parent_tool_use_id: "agent-1" } })
    for (let index = 0; index < 250; index++) {
      seam.emit("model.content.delta", { sessionId: "experiment-seam", data: { delta: { type: "text_delta", text: "x" }, block_key: "answer" } })
    }
    await seam.bus.drain()

    expect(seam.toolInputs).toEqual(["run-1"])
    await seam.observers.onTurnComplete("turn_end")
    expect(seam.subscribed).toEqual(["tool.input.completed"])
    await seam.observers.dispose()
    await seam.bus.dispose()
  })

  it("With the experiments module off, the session subscribes to no runtime event for observers", async () => {
    const seam = chatSeam({ experiments: false })
    seam.emit("tool.input.completed", { sessionId: "experiment-seam", data: { tool_use: runToolUse } })
    await seam.bus.drain()
    await seam.observers.onTurnComplete("turn_end")

    expect(seam.subscribed).toEqual([])
    expect(seam.toolInputs).toEqual([])
    await seam.observers.dispose()
    await seam.bus.dispose()
  })
})
