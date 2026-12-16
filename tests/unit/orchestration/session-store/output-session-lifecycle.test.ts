import { describe, it, expect, afterEach, jest, spyOn } from "bun:test"
import { createOutputSession, type OutputSession } from "../../../../src/orchestration/session-store/output-session"
import { createMocks, makeAssistantTextEvent } from "./_output-session-fixtures"

describe("createOutputSession — queue/lifecycle/question handling", () => {
  let session: OutputSession | null = null

  afterEach(() => {
    session?.dispose()
    session = null
  })

  it("captures provider session ID from turn completion event", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    expect(session.sessionId).toBeNull()
    session.dispatchRuntimeEvent({
      type: "model.turn.completed",
      data: { type: "model.turn.completed", session_id: "test-session-123" },
    })
    expect(session.sessionId).toBe("test-session-123")
  })

  it("restores a withdrawn message in place and drains the queue in order with attachments intact", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    const images = [{ mediaType: "image/png", data: "aGk=" }]
    expect(session.drainQueued()).toEqual([])
    session.pushUserMessage("first [Image #1]", 1000, { queued: true, dispatchIds: ["cell-1"], submissionIds: ["queued-1"], images })
    session.pushUserMessage("second", 2000, { queued: true, dispatchIds: ["cell-2"] })
    expect(updateEntry.mock.calls.at(-1)?.[0].outputBlocks?.[0]).toMatchObject({
      kind: "userMessage", pending: true, injected: false, submissionIds: ["queued-1"], images,
    })
    const restore = session.withdrawQueued(["cell-1"])
    expect(session.getBlocks()).toMatchObject([{ kind: "userMessage", content: "second" }])
    expect(session.withdrawQueued(["cell-3"])).toBeNull()
    restore?.()
    expect(session.drainQueued()).toEqual(["first [Image #1]", "second"])
    expect(session.hasQueued()).toBe(false)
    expect(session.getBlocks()[0]).toMatchObject({ kind: "userMessage", pending: false, images })
  })

  it("disposes idempotently, cancelling a pending sync and ignoring later events", () => {
    jest.useFakeTimers()
    const clock = spyOn(performance, "now").mockReturnValue(1000)
    try {
      const { updateEntry } = createMocks()
      session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
      session.flush()
      updateEntry.mockClear()
      session.dispatchRuntimeEvent(makeAssistantTextEvent("pending"))
      expect(updateEntry).not.toHaveBeenCalled()
      session.dispose()
      session.dispose()
      session.dispatchRuntimeEvent(makeAssistantTextEvent("ignored"))
      jest.advanceTimersByTime(20)
      expect(updateEntry).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
      jest.useRealTimers()
    }
  })

  it("cancelling a later question leaves the earlier answer intact", () => {
    const { updateEntry } = createMocks()
    session = createOutputSession({ updateEntry, executionCwd: "/workspace" })
    session.pushQuestion("tool_q1", [{ question: "Which color?", choices: [{ kind: "option", label: "Red" }], multiSelect: false }], 1)

    session.answerQuestion("tool_q1", { answers: { "Which color?": "Red" }, chosen: { "Which color?": ["choice-1"] } })
    session.pushQuestion("tool_q2", [{ question: "Which size?", choices: [{ kind: "option", label: "Small" }], multiSelect: false }], 2)
    session.cancelQuestion("tool_q2")
    session.flush()

    const questions = updateEntry.mock.calls.at(-1)?.[0].outputBlocks?.filter((block) => block.kind === "question")
    expect(questions).toMatchObject([
      { toolUseId: "tool_q1", answers: { "Which color?": "Red" } },
      { toolUseId: "tool_q2", cancelled: true },
    ])
    expect(questions?.[0]?.cancelled).toBeUndefined()
  })
})
