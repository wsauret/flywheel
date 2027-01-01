import { describe, expect, test } from "bun:test"
import { subagentSessionActions } from "../../../../../../src/orchestration/session/control/messaging/child-session-run-evidence.js"

describe("child session admission from run evidence", () => {
  test("a running child admits a message, Interrupt, and Stop", () => {
    expect(subagentSessionActions("active", { run: { status: "created" } }))
      .toEqual(["session.send", "subagent.interrupt", "background.terminate", "session.delete"])
  })

  test("an interrupted or crash-interrupted child admits a message, Resume, and Stop: its parent's call still waits on it, and a message resumes it", () => {
    expect(subagentSessionActions("inactive", { run: { status: "paused" } })).toEqual(["session.send", "subagent.resume", "background.terminate", "session.delete"])
    expect(subagentSessionActions("inactive", { run: { status: "interrupted", interruptionReason: "runtime_restarted" } })).toEqual(["session.send", "subagent.resume", "background.terminate", "session.delete"])
    expect(subagentSessionActions("active", { run: { status: "paused" } })).toEqual(["session.send", "subagent.resume", "background.terminate", "session.delete"])
  })

  test("a paused child that continues by itself admits Interrupt and Cancel, not Resume", () => {
    expect(subagentSessionActions("active", { run: { status: "paused" } }, true)).toEqual(["session.send", "subagent.interrupt", "background.terminate", "session.delete"])
  })

  test("every inactive child that is not final admits explicit Resume and Cancel", () => {
    for (const status of ["partial", "failed", "interrupted"] as const) {
      expect(subagentSessionActions("inactive", { run: { status } }))
        .toEqual(["subagent.resume", "background.terminate", "session.delete"])
    }
    expect(subagentSessionActions("inactive", { run: { status: "created" } })).toEqual(["subagent.resume", "background.terminate", "session.delete"])
  })

  test("a completed child admits a new assignment but not Resume, while cancellation stays final", () => {
    expect(subagentSessionActions("inactive", { run: { status: "completed" } })).toEqual(["session.send", "session.delete"])
    for (const status of ["stopped", "cancelled"] as const) {
      expect(subagentSessionActions("inactive", { run: { status } })).toEqual(["session.delete"])
    }
    expect(subagentSessionActions("active")).toEqual(["session.delete"])
  })
})
