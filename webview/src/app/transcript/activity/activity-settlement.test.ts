import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { mountActivityStatus } from "../render-ownership-loader-fixture.js"

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

describe("mounted activity settlement", () => {
  test("the runtime start survives a mid-status mount and each new status restarts its count", () => {
    const frame = { sessionId: "session-a", activity: "thinking", activityStartedAt: 1000, now: 26000, transcriptAvailable: true, atTail: true, settledOutputPosition: null, appliedOutputPosition: 1, transcriptText: "" } as const
    const mounted = mountActivityStatus(frame)
    try {
      assert.equal(mounted.statusText(), "Thinking…25s")
      mounted.setFrame({ ...frame, activity: "generating", activityStartedAt: 26000 })
      assert.equal(mounted.statusText(), "Generating…0s")
      mounted.setFrame({ ...frame, activity: "generating", activityStartedAt: 26010 })
      assert.equal(mounted.statusText(), "Generating…0s")
      mounted.setFrame({ ...frame, activity: "executing_tools", activityStartedAt: 26000, now: 30000 })
      assert.equal(mounted.statusText(), "Executing…4s")
      mounted.setFrame({ ...frame, activityStartedAt: 30000, now: 31000 })
      assert.equal(mounted.statusText(), "Thinking…1s")
      mounted.setFrame({ ...frame, activity: "idle", waitingOn: "Waiting on parent", activityStartedAt: 12000 })
      assert.equal(mounted.statusText(), "Waiting on parent14s")
      mounted.setFrame({ ...frame, activity: "waiting", activityStartedAt: null })
      assert.equal(mounted.statusText(), "Waiting…")
    } finally {
      mounted.dispose()
    }
  })

  test("the streamed token count rises in place beside a running activity, and only there", () => {
    const frame = { sessionId: "session-a", activity: "thinking", activityStartedAt: 1000, now: 13000, transcriptAvailable: true, atTail: true, settledOutputPosition: null, appliedOutputPosition: 1, transcriptText: "" } as const
    const mounted = mountActivityStatus(frame)
    try {
      assert.equal(mounted.statusText(), "Thinking…12s", "no count before the first output")
      mounted.setFrame({ ...frame, streamingOutputChars: 400 })
      assert.equal(mounted.statusText(), "Thinking…12s↓ 100 tokens")
      const count = mounted.statusCount()
      assert.ok(count)
      mounted.setFrame({ ...frame, streamingOutputChars: 4800 })
      assert.equal(mounted.statusText(), "Thinking…12s↓ 1.2k tokens")
      assert.equal(mounted.statusCount(), count, "a new count changes the text of the same node")
      mounted.setFrame({ ...frame, activity: "waiting", streamingOutputChars: 4800 })
      assert.equal(mounted.statusText(), "Waiting…12s↑ 1.2k tokens")
      mounted.setFrame({ ...frame, activity: "idle", waitingOn: "Waiting on parent", streamingOutputChars: 4800 })
      assert.equal(mounted.statusText(), "Waiting on parent12s")
    } finally {
      mounted.dispose()
    }
  })

  test("a session parked on a reply shows what it waits on, and the row exits when the wait ends", () => {
    const parked = { sessionId: "session-a", activity: "idle", transcriptAvailable: true, atTail: true, settledOutputPosition: 1, appliedOutputPosition: 1, transcriptText: "" } as const
    const mounted = mountActivityStatus({ ...parked, waitingOn: "Waiting on parent" })
    try {
      assert.equal(mounted.statusHidden(), false)
      assert.equal(mounted.text(), "Waiting on parent")
      mounted.setFrame(parked)
      mounted.flushFrame()
      mounted.flushFrame()
      assert.equal(mounted.statusExiting(), true)
    } finally {
      mounted.dispose()
    }
  })

  test("a hidden row keeps its verb only while it collapses, also when the wait ends across a restart", async () => {
    const waiting = { sessionId: "session-a", activity: "waiting", transcriptAvailable: true, atTail: true, settledOutputPosition: null, appliedOutputPosition: 1, transcriptText: "" } as const
    const idle = { ...waiting, activity: "idle" } as const
    const mounted = mountActivityStatus(waiting)
    try {
      const row = mounted.statusNode()
      assert.equal(mounted.text(), "Waiting…")
      // A restarted service states the end of the turn as a recovery barrier,
      // and the row holds until the transcript covers it.
      mounted.setFrame({ ...idle, settledOutputPosition: { recovery: "2:session-a:4" } })
      assert.equal(mounted.text(), "Waiting…")
      mounted.setFrame(idle)
      const collapse = mounted.transition()
      mounted.flushFrame()
      mounted.flushFrame()
      await settle()
      assert.equal(mounted.statusExiting(), true)
      assert.equal(mounted.statusHidden(), true)
      assert.equal(mounted.statusText(), "Waiting…", "the verb fades with the row")
      collapse.finish()
      await settle()
      assert.equal(mounted.statusText(), "", "an idle session's row holds no text")
      assert.equal(mounted.statusNode(), row, "the row stays mounted")

      // Without a transition, as under reduced motion, nothing ends later.
      mounted.setFrame({ ...idle, waitingOn: "Waiting" })
      assert.equal(mounted.text(), "Waiting")
      mounted.setFrame(idle)
      mounted.flushFrame()
      mounted.flushFrame()
      await settle()
      assert.equal(mounted.statusText(), "")

      mounted.setFrame(waiting)
      mounted.setFrame(idle)
      const cut = mounted.transition()
      mounted.flushFrame()
      mounted.flushFrame()
      mounted.setFrame({ ...waiting, activity: "generating" })
      cut.cancel()
      await settle()
      assert.equal(mounted.text(), "Generating…", "a turn that starts during the collapse keeps its verb")
    } finally {
      mounted.dispose()
    }
  })

  test("idle shows no activity until a turn starts, then holds its verb until the transcript applies the causal anchor", () => {
    const idle = { sessionId: "session-a", activity: "idle", transcriptAvailable: true, atTail: true, settledOutputPosition: 1, appliedOutputPosition: 1, transcriptText: "Transcript" } as const
    const mounted = mountActivityStatus(idle)
    try {
      assert.equal(mounted.text(), "Transcript")
      assert.equal(mounted.statusExiting(), true)
      assert.equal(mounted.pendingFrames(), 0)

      mounted.setFrame({ ...idle, activity: "generating", settledOutputPosition: null })
      assert.equal(mounted.text(), "TranscriptGenerating…")
      mounted.setFrame({
        sessionId: "session-a",
        activity: "idle",
        transcriptAvailable: true,
        atTail: true,
        settledOutputPosition: 4,
        appliedOutputPosition: 3,
        transcriptText: "Final answer",
      })
      assert.equal(mounted.statusHidden(), false)
      assert.equal(mounted.text(), "Final answerGenerating…")
      assert.equal(mounted.pendingFrames(), 0)

      mounted.setFrame({
        sessionId: "session-a",
        activity: "idle",
        transcriptAvailable: true,
        atTail: true,
        settledOutputPosition: 4,
        appliedOutputPosition: 4,
        transcriptText: "Final answer",
      })
      assert.equal(mounted.statusHidden(), false)
      assert.equal(mounted.text(), "Final answerGenerating…")
      assert.equal(mounted.pendingFrames(), 1)

      mounted.publish()
      assert.equal(mounted.pendingFrames(), 1)
      mounted.flushFrame()
      assert.equal(mounted.statusExiting(), false)
      assert.equal(mounted.pendingFrames(), 1)

      mounted.publish()
      assert.equal(mounted.pendingFrames(), 1)
      mounted.flushFrame()
      assert.equal(mounted.statusExiting(), true)
      assert.equal(mounted.statusText(), "Generating…")

      mounted.setFrame({
        sessionId: "session-a",
        activity: "idle",
        transcriptAvailable: true,
        atTail: true,
        settledOutputPosition: 5,
        appliedOutputPosition: 4,
        transcriptText: "Later output",
      })
      assert.equal(mounted.text(), "Later output")
      assert.equal(mounted.statusExiting(), true)
      assert.equal(mounted.pendingFrames(), 0)
    } finally {
      mounted.dispose()
    }
  })

  test("keyed session replacement and removal cancel pending exit without carrying a verb", () => {
    const mounted = mountActivityStatus()
    try {
      mounted.setFrame({
        sessionId: "session-a",
        activity: "idle",
        transcriptAvailable: false,
        atTail: true,
        settledOutputPosition: 1,
        appliedOutputPosition: 1,
        transcriptText: "",
      })
      assert.equal(mounted.pendingFrames(), 1)
      mounted.setFrame({
        sessionId: "session-b",
        activity: "idle",
        transcriptAvailable: true,
        atTail: true,
        settledOutputPosition: 2,
        appliedOutputPosition: 1,
        transcriptText: "",
      })
      assert.equal(mounted.text(), "")
      assert.equal(mounted.statusExiting(), true)
      assert.equal(mounted.pendingFrames(), 0)

      mounted.setFrame({
        sessionId: "session-b",
        activity: "thinking",
        transcriptAvailable: false,
        atTail: false,
        settledOutputPosition: null,
        appliedOutputPosition: null,
        transcriptText: "",
      })
      assert.equal(mounted.text(), "Thinking…")
      mounted.setFrame({
        sessionId: "session-b",
        activity: "idle",
        transcriptAvailable: false,
        atTail: true,
        settledOutputPosition: 2,
        appliedOutputPosition: 2,
        transcriptText: "",
      })
      assert.equal(mounted.pendingFrames(), 1)
      mounted.setFrame({
        sessionId: undefined,
        activity: "idle",
        transcriptAvailable: true,
        atTail: true,
        settledOutputPosition: 3,
        appliedOutputPosition: 2,
        transcriptText: "",
      })
      assert.equal(mounted.text(), "")
      assert.equal(mounted.pendingFrames(), 0)
    } finally {
      mounted.dispose()
    }
  })
})
