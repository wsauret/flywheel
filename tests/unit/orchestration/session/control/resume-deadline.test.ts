import { describe, expect, spyOn, test } from "bun:test"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { resumeWithinDeadline, type ResumeWindow } from "../../../../../src/orchestration/session/control/resume-deadline.js"

/** A deadline that the test fires, so no test waits a minute. */
function manualDeadline() {
  let fire = (): void => {}
  return { setTimer: (deadline: () => void) => { fire = deadline; return () => {} }, fire: () => fire() }
}

// One owner bounds every Resume: the caller's abort cuts it only before its
// commit point, and a window that the deadline closed refuses the commit, so
// a withdrawn Resume changes nothing (PI-AGENT-140).
describe("resumeWithinDeadline", () => {
  test("rejects with the caller's abort before the commit point, also while the work waits outside its window", async () => {
    const caller = new AbortController()
    const resumed = resumeWithinDeadline({ entry: "process.resume", signal: caller.signal }, () => new Promise(() => {}))
    caller.abort(new Error("interrupted"))
    await expect(resumed).rejects.toThrow("interrupted")
  })

  test("answers with the work's own answer after the commit point, whatever the caller's abort", async () => {
    const caller = new AbortController()
    const finish = Promise.withResolvers<void>()
    const resumed = resumeWithinDeadline({ entry: "process.resume", signal: caller.signal }, async (window) => {
      window.commit()
      await finish.promise
      return { ok: true }
    })
    caller.abort(new Error("interrupted"))
    finish.resolve()
    expect(await resumed).toEqual({ ok: true })
  })

  // No caller reads the answer of work that an accepted answer left
  // running, so its later refusal or throw writes one record of its kind.
  test("records work that refuses or throws after its accepted answer once, by kind", async () => {
    const warn = spyOn(Log.create({ service: "resume-deadline" }), "warn").mockImplementation(() => {})
    try {
      for (const [kind, end] of [["refused", { ok: false, error: "the run could not start" }], ["threw", new Error("start failed")]] as const) {
        const deadline = manualDeadline()
        const committed = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        const resumed = resumeWithinDeadline({ entry: "workflow.resume", setTimer: deadline.setTimer }, async (window) => {
          window.commit()
          committed.resolve()
          await finish.promise
          if (end instanceof Error) throw end
          return end
        })
        await committed.promise
        deadline.fire()
        expect(await resumed).toEqual({ ok: true, starting: true })
        finish.resolve()
        await Bun.sleep(0)
        expect(warn.mock.calls.at(-1)).toEqual(["resume failed after its accepted answer", expect.objectContaining({ entry: "workflow.resume", kind })])
      }
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  test("closes the window of a withdrawn Resume, so a late commit throws", async () => {
    const deadline = manualDeadline()
    const reached = Promise.withResolvers<ResumeWindow>()
    const late = Promise.withResolvers<void>()
    const resumed = resumeWithinDeadline({ entry: "subagent.resume", setTimer: deadline.setTimer }, async (window) => {
      reached.resolve(window)
      await late.promise
      window.commit()
      return { ok: true }
    })
    const window = await reached.promise
    deadline.fire()
    expect(await resumed).toEqual({ ok: false, error: "The Resume was withdrawn after one minute while it waited on the saved state of the work. Nothing changed. Resume again once that is done." })
    expect(window.signal.aborted).toBe(true)
    expect(() => window.commit()).toThrow()
  })
})
