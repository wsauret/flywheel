import { describe, it, expect, afterEach, spyOn } from "bun:test"
import { createOutputSession, type OutputSession } from "../../../../src/orchestration/session-store/output-session"
import { createMocks, flushMicrotasks, makeAssistantThinkingEvent } from "./_output-session-fixtures"

describe("createOutputSession — model phase + flush", () => {
  let session: OutputSession | null = null
  /** The count the store holds: it folds each patch over the entry, so a
   *  patch without the count keeps the last one published. */
  const storedChars = (updateEntry: ReturnType<typeof createMocks>["updateEntry"]): number | undefined =>
    updateEntry.mock.calls.map(([patch]) => patch.streamingOutputChars).filter((chars) => chars !== undefined).at(-1)

  afterEach(() => {
    session?.dispose()
    session = null
  })

  it("streams a person's command in place without claiming the agent's phase or its moving directory", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: () => "/workspace/worktree", projectRoot: "/workspace" })
    const toolUseId = "person-shell:2c595c84-3110-4501-b0e9-e0156ded66bf"
    const command = { toolUseId, processId: "proc", description: "pwd", startedAtMs: 100 }
    session.pushUserMessage("next turn", 101, { queued: true })
    session.dispatchRuntimeEvent({ type: "model.content.delta", data: { delta: { type: "thinking_delta", thinking: "thinking" }, block_key: "idea" } })
    session.dispatchRuntimeEvent({ type: "tool.background_command.recorded", data: { ...command, state: "running" } })
    expect(session.getBlocks()).toMatchObject([
      { kind: "thinking", status: "streaming" },
      { kind: "tool", id: toolUseId, name: "bash", executionCwd: "/workspace", status: "completed", background: true, personShell: { shell: process.platform === "win32" ? "PowerShell" : "Bash" }, presentation: { detail: "pwd" } },
      { kind: "userMessage", pending: true },
    ])
    expect(session.streamPhase).toBe("thinking")
    expect(updateEntry.mock.calls.at(-1)?.[0].step).toBeUndefined()
    session.dispatchRuntimeEvent({ type: "tool.execution_output.delta", data: { tool_use_id: toolUseId, output: "partial" } })
    session.endTurn()
    session.flush()
    expect(updateEntry.mock.calls.at(-1)?.[0].streamingToolText?.[toolUseId]).toMatchObject({ content: "partial" })
    session.dispatchRuntimeEvent({ type: "tool.background_command.recorded", data: { ...command, state: "settled", status: "failed", exitCode: 2, settledAtMs: 140 } })
    expect(updateEntry.mock.calls.at(-1)?.[0].outputChanges).toMatchObject({
      fullResync: false, changes: [{ kind: "upsert", index: 1, block: { id: toolUseId, endedAt: 140, exitCode: 2, personShell: { outcome: "failed" } } }],
    })
    session.dispatchRuntimeEvent({ type: "tool.execution_output.recorded", data: { tool_use_id: toolUseId, output: "final" } })
    session.flush()
    expect(session.getBlocks()[1]).toMatchObject({ id: toolUseId, content: "final", exitCode: 2 })
    expect(updateEntry.mock.calls.at(-1)?.[0].streamingToolText?.[toolUseId]).toBeUndefined()
  })

  it("shows a failed launch with no prior running record or output, without starting a turn", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/other", projectRoot: "/workspace" })
    const toolUseId = "person-shell:32b4321a-7bda-431b-b1cc-2d3bed45554f"
    session.dispatchRuntimeEvent({ type: "tool.background_command.recorded", data: {
      toolUseId, processId: "proc", description: "pwd", startedAtMs: 100, state: "settled", status: "failed", settledAtMs: 100,
    } })
    expect(session.getBlocks()).toMatchObject([{ kind: "tool", id: toolUseId, executionCwd: "/workspace", endedAt: 100, personShell: { outcome: "failed" } }])
    expect(session.streamPhase).toBeNull()
  })

  // ── Model phase transitions ──

  it("publishes a standalone settled thought without a live phase", async () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })

    await flushMicrotasks()
    expect(updateEntry).not.toHaveBeenCalled()
    session.dispatchRuntimeEvent(makeAssistantThinkingEvent("pondering"))
    await flushMicrotasks()
    expect(updateEntry.mock.calls.at(-1)?.[0]).toMatchObject({
      streamPhase: null,
      outputBlocks: [expect.objectContaining({ kind: "thinking", content: "pondering" })],
    })
  })

  it("enters thinking on an empty delta and counts subsequent whitespace", () => {
    // Regression: Opus extended-reasoning turns emit an empty thinking_delta from
    // content_block_start before streaming any thinking text (sometimes the entire
    // thinking block streams only as signature_delta and no thinking text ever arrives).
    // The phase must still flip to "thinking" the moment that signal arrives, not on
    // the eventual text_delta.
    const clock = spyOn(performance, "now").mockReturnValue(1_000)
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      session.dispatchRuntimeEvent({
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "thinking_delta", thinking: "" }, block_key: "thinking" },
      })
      session.flush()
      expect(updateEntry.mock.calls.at(-1)?.[0].streamPhase).toBe("thinking")

      clock.mockReturnValue(1_300)
      session.dispatchRuntimeEvent({
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "thinking_delta", thinking: "\n\n\n\n" }, block_key: "thinking" },
      })
      expect(storedChars(updateEntry)).toBe(4)
    } finally {
      clock.mockRestore()
    }
  })

  it("paces character counts between phase changes and resets the phase and count on the next turn", () => {
    // A live stream's deltas arrive more than one 16 ms frame apart, so each
    // one syncs the store as it lands. The case steps a frozen clock one
    // frame before each delta, so neither the frame nor the cadence depends
    // on how fast this process runs.
    let now = 1_000
    const clock = spyOn(performance, "now").mockImplementation(() => now)
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      const delta = (payload: { type: "text_delta"; text: string } | { type: "thinking_delta"; thinking: string }, blockKey: string) => {
        now += 20
        session?.dispatchRuntimeEvent({
          type: "model.content.delta",
          data: { type: "model.content.delta", delta: payload, block_key: blockKey },
        })
      }

      delta({ type: "text_delta", text: "first " }, "answer")
      session.flush()
      expect(updateEntry.mock.calls.at(-1)?.[0].streamPhase).toBe("generating")
      expect(storedChars(updateEntry)).toBe(6)

      // Within the cadence the text still syncs at frame rate, the count does not.
      delta({ type: "text_delta", text: "second" }, "answer")
      session.flush()
      expect(updateEntry.mock.calls.at(-1)?.[0].outputBlocks).toBeDefined()
      expect(storedChars(updateEntry)).toBe(6)

      // A phase change carries the exact count, with the characters of the
      // delta that changed the phase.
      delta({ type: "thinking_delta", thinking: "hm" }, "thinking")
      session.flush()
      expect(updateEntry.mock.calls.at(-1)?.[0].streamPhase).toBe("thinking")
      expect(storedChars(updateEntry)).toBe(14)

      session.beginTurn()
      session.flush()
      expect(updateEntry.mock.calls.at(-1)?.[0].streamPhase).toBeNull()
      expect(storedChars(updateEntry)).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })

  // ── Flush interval ──

  it("flushes terminal tool availability through a pending coalesced sync without a second sync", async () => {
    // The sync stays pending only inside the 16 ms frame after the last one.
    // A frozen clock keeps both events inside that frame, so a stall of this
    // process cannot turn the coalesced sync into an immediate one.
    const clock = spyOn(performance, "now").mockReturnValue(1_000)
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      session.flush()
      updateEntry.mockClear()

      session.dispatchRuntimeEvent({
        type: "model.assistant_message.recorded",
        data: {
          message: {
            content: [{ type: "tool_use", id: "toolu_bash", name: "bash", input: { command: "printf final" } }],
          },
        },
      })
      expect(updateEntry.mock.calls).toHaveLength(0)

      session.dispatchRuntimeEvent({
        type: "tool.result.available",
        data: {
          tool_use_id: "toolu_bash",
          content: [{ type: "text", text: "final" }],
          outcome: "ok",
        },
      })

      expect(updateEntry.mock.calls).toHaveLength(1)
      expect(updateEntry.mock.calls[0]?.[0].outputBlocks).toContainEqual(
        expect.objectContaining({ kind: "tool", id: "toolu_bash", status: "completed", content: "final" }),
      )

      await flushMicrotasks()
      expect(updateEntry.mock.calls).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  it("publishes a settled background command's end before dispatch returns, ahead of the status that drops the command", () => {
    // The frozen clock keeps the record inside the frame after the result's
    // sync, so only the immediate flush can publish it before the status.
    const clock = spyOn(performance, "now").mockReturnValue(1_000)
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      session.dispatchRuntimeEvent({
        type: "model.assistant_message.recorded",
        data: { message: { content: [{ type: "tool_use", id: "toolu_bg", name: "bash", input: { command: "sleep 45", run_in_background: true } }] } },
      })
      session.dispatchRuntimeEvent({
        type: "tool.result.available",
        data: { tool_use_id: "toolu_bg", content: [{ type: "text", text: "started" }], outcome: "ok", details: { background: true } },
      })
      updateEntry.mockClear()

      session.dispatchRuntimeEvent({
        type: "tool.background_command.recorded",
        data: { toolUseId: "toolu_bg", processId: "proc-1", description: "sleep 45", startedAtMs: 1_010, state: "settled", status: "completed", exitCode: 0, settledAtMs: 46_600 },
      })

      expect(updateEntry.mock.calls.at(-1)?.[0].outputBlocks).toContainEqual(
        expect.objectContaining({ kind: "tool", id: "toolu_bg", endedAt: 46_600 }),
      )
    } finally {
      clock.mockRestore()
    }
  })
})
