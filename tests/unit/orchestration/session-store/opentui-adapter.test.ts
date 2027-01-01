import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { EventBus, createEmit } from "../../../../src/infra/substrate/events/event-bus.js"
import { createRuntimeEvent } from "../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js"
import type { RuntimeEvent } from "../../../../src/infra/substrate/runtime-facts/runtime-event-types.js"
import type { ChatEntryPatch } from "../../../../src/orchestration/session-store/types.js"
import { connectSessionOutput, SessionEventAdapter } from "../../../../src/orchestration/session-store/event-adapter.js"
import { discardingSessionFactWriter } from "../../../helpers/event-writer-doubles.js"
import { createOutputSession } from "../../../../src/orchestration/session-store/output-session.js"

type Emit = ReturnType<typeof createEmit>

function emitRuntime(emit: Emit, sessionId: string, event: RuntimeEvent): void {
  emit(event.type, { sessionId, data: event.data })
}

describe("SessionEventAdapter", () => {
  let adapter: SessionEventAdapter | null = null
  let disconnect: (() => void) | undefined

  afterEach(() => {
    disconnect?.()
    disconnect = undefined
    adapter = null
  })

  const connect = (bus: EventBus, connected: SessionEventAdapter) => {
    disconnect = connectSessionOutput({ bus, writer: discardingSessionFactWriter() }, connected, "test-session-output")
  }

  it("pauses the clock for ask_user, resumes at the event timestamp and keeps it running while parked on work", () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []
    adapter = chatAdapter(patches)
    connect(bus, adapter)
    emit("agent.user_input.awaiting", { sessionId: "s1", data: {} })

    expect(patches).toEqual([{ runnerState: "awaiting_user", streamingStartedAt: null, waitingOnBackgroundWork: false }])
    emit("agent.user_input.resumed", { sessionId: "s1", timestamp: 1234, data: {} })
    expect(patches).toHaveLength(2)
    expect(patches[1]).toEqual({ runnerState: "streaming", streamingStartedAt: 1234, waitingOnBackgroundWork: false })

    emit("agent.turn.parked", { sessionId: "s1", data: { handoffWritten: false, turnCount: 1, activeBackgroundCount: 2, parkedOnBackgroundWork: false, userResumeRequired: false, park: "waiting_on_work" } })

    expect(patches.slice(2)).toEqual([{ runnerState: "idle", waitingOnBackgroundWork: true }])
  })

  it("reports an interrupted turn idle at the cut, before the loop parks after its record", () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []

    adapter = chatAdapter(patches)
    connect(bus, adapter)

    emit("agent.turn.interrupted", { sessionId: "s1", data: {} })
    const atRest = { runnerState: "idle", streamingStartedAt: null, waitingOnBackgroundWork: false } as const
    // The cut turn can have been reconnecting, and it reports no later connection state.
    const cut = { ...atRest, connectionState: "connected" } as const
    expect(patches).toEqual([cut])
    emit("agent.turn.parked", { sessionId: "s1", data: { handoffWritten: false, turnCount: 1, activeBackgroundCount: 1, parkedOnBackgroundWork: false, userResumeRequired: true, park: "interrupted" } })

    // Background work still runs, but the park waits for the person.
    expect(patches).toEqual([cut, atRest])
  })

  it("reports a finished turn idle only when the loop parks, not at its logical end", () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []

    adapter = chatAdapter(patches)
    connect(bus, adapter)

    emit("agent.logical_turn.started", { sessionId: "s1", data: { origin: "user", reason: "new_input" } })
    emit("agent.logical_turn.ended", { sessionId: "s1", data: { status: "completed" } })
    // Input queued behind the turn, or an observer's nudge, starts the next
    // logical turn at once: the loop never yields between the two.
    emit("agent.logical_turn.started", { sessionId: "s1", data: { origin: "background", reason: "queued_input" } })
    emit("agent.turn.parked", { sessionId: "s1", data: { handoffWritten: false, turnCount: 2, activeBackgroundCount: 0, parkedOnBackgroundWork: false, userResumeRequired: false, park: "idle" } })

    expect(patches.at(-1)).toEqual({ runnerState: "idle", streamingStartedAt: null, waitingOnBackgroundWork: false })
    expect(patches.flatMap((patch) => patch.runnerState ?? [])).toEqual(["streaming", "streaming", "idle"])
  })

  it("keeps concurrent members' output, pending input, and lifecycle in their ordinary sessions", () => {
    const first: ChatEntryPatch[] = []
    const second: ChatEntryPatch[] = []
    const bus = new EventBus()
    const emit = createEmit(bus)
    adapter = chatAdapter(first)
    connect(bus, adapter)
    const sibling = chatAdapter(second)
    const siblingBus = new EventBus()
    const disconnectSibling = connectSessionOutput({ bus: siblingBus, writer: discardingSessionFactWriter() }, sibling, "test-sibling-output")
    try {
      emit("agent.logical_turn.started", { sessionId: "member-a", data: { origin: "system", reason: "new_input" } })
      emitRuntime(emit, "member-a", createRuntimeEvent("model.assistant_message.recorded", {
        type: "model.assistant_message.recorded", entry_id: "assistant-entry", message: { content: [{ type: "text", text: "Reading the parser." }] },
      }))
      emit("agent.message.injected", { sessionId: "member-a", data: { message: "wrap up", origin: "user", pending: true } })
      emit("agent.user_input.awaiting", { sessionId: "member-a", data: {} })
      adapter.flush()
      sibling.flush()
      const blocks = first.findLast((patch) => patch.outputBlocks)?.outputBlocks
      expect(blocks).toContainEqual(expect.objectContaining({ kind: "text", content: "Reading the parser." }))
      expect(blocks).toContainEqual(expect.objectContaining({ kind: "userMessage", content: "wrap up", pending: true }))
      expect(first.findLast((patch) => patch.runnerState)?.runnerState).toBe("awaiting_user")
      expect(second.flatMap((patch) => patch.outputBlocks ?? [])).toEqual([])
      expect(second.some((patch) => patch.runnerState !== undefined)).toBe(false)
    } finally {
      disconnectSibling()
    }
  })

  it("publishes the queued echo and its delivery in their respective emit ticks", () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []
    adapter = chatAdapter(patches)
    connect(bus, adapter)
    const clock = spyOn(performance, "now").mockReturnValue(1000)
    try {
      // Both events must bypass the active store debounce window.
      adapter.flush()
      patches.length = 0
      emit("agent.message.injected", { sessionId: "s1", data: { message: "queued", origin: "user", pending: true } })
      expect(patches.at(-1)?.outputBlocks).toEqual([expect.objectContaining({ kind: "userMessage", content: "queued", pending: true, injected: false })])
      patches.length = 0
      emitRuntime(emit, "s1", { type: "model.user_message.recorded", data: { type: "model.user_message.recorded", message: { content: "queued", origin: "user" } } })
      expect(patches.at(-1)?.outputBlocks).toEqual([expect.objectContaining({ kind: "userMessage", content: "queued", pending: false })])
    } finally {
      clock.mockRestore()
    }
  })

  it.each([
    ["submission", { submissionIds: ["first"] }],
    ["held cell", { dispatchIds: ["cell-first"] }],
  ])("keeps a later message queued when the agent reads the one its %s names (PI-INTERACTION-227)", (_, identity) => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []
    adapter = chatAdapter(patches)
    connect(bus, adapter)
    for (const id of ["first", "second"]) emit("agent.message.injected", { sessionId: "s1", data: { message: id, origin: "user", pending: true, submissionIds: [id], dispatchIds: [`cell-${id}`] } })
    emitRuntime(emit, "s1", { type: "model.user_message.recorded", data: { type: "model.user_message.recorded", message: { content: "first", origin: "user", ...identity } } })
    expect(patches.findLast((patch) => patch.outputBlocks)?.outputBlocks).toEqual([
      expect.objectContaining({ content: "first", pending: false }),
      expect.objectContaining({ content: "second", pending: true }),
    ])
  })

  it("shows compaction only for the main agent", () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []
    adapter = chatAdapter(patches)
    connect(bus, adapter)

    emit("agent.compaction.started", { sessionId: "s1", data: { type: "agent.compaction.started", parent_tool_use_id: "toolu_sub" } })
    emit("agent.compaction.completed", { sessionId: "s1", data: { type: "agent.compaction.completed", status: "completed", parent_tool_use_id: "toolu_sub" } })
    adapter.flush()

    expect(patches.some((p) => "compactionStartedAt" in p)).toBe(false)
    expect(patches.at(-1)?.outputBlocks).toEqual([])
    emit("agent.compaction.started", { sessionId: "s1", data: { type: "agent.compaction.started" } })
    expect(patches.at(-1)).toEqual({ compactionStartedAt: expect.any(Number) })
  })

  it("keeps review evidence on its own system block and off the next error", async () => {
    const bus = new EventBus()
    const emit = createEmit(bus)
    const patches: ChatEntryPatch[] = []

    adapter = chatAdapter(patches)
    connect(bus, adapter)

    const { buildMutationDiffEvidence } = await import("../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js")
    const mutationEvidence = await buildMutationDiffEvidence({
      version: 1, files: ["provider-quirks", "new-package"].map(path => ({ path, change: "modified", unifiedDiff: "@@ -1 +1 @@\n-old\n+new" })), omissions: [],
    }, "review", async () => {})
    emit("agent.system_message.recorded", {
      sessionId: "s1",
      data: { id: "review-notice:run-1", message: "Updated skill: `provider-quirks`. Created skill: `new-package`.", mutationEvidence },
    })
    const review = patches.at(-1)?.outputBlocks?.find((block) => block.kind === "system")
    expect(review).toMatchObject({ id: "review-notice:run-1", message: "Updated skill: `provider-quirks`. Created skill: `new-package`.", mutationEvidence })

    emit("agent.system_message.recorded", { sessionId: "s1", data: { message: "worker tree flush failed", level: "error" } })
    const ordinary = patches.at(-1)?.outputBlocks?.at(-1)
    expect(ordinary).toMatchObject({ kind: "system", message: "worker tree flush failed", level: "error" })
    expect(ordinary).not.toHaveProperty("mutationEvidence")
  })
})

/** The adapter of a session that has a transcript of its own, as a chat's. */
function chatAdapter(patches: ChatEntryPatch[]): SessionEventAdapter {
  const push = (patch: ChatEntryPatch) => { patches.push(patch) }
  return new SessionEventAdapter({ updateEntry: push, outputSession: createOutputSession({ executionCwd: "/workspace", updateEntry: push }) })
}
