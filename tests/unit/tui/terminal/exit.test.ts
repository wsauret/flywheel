import { expect, it, jest, mock, spyOn } from "bun:test"
import * as fs from "node:fs"
import { exitTUI, leaveTerminal, registerPreExitCleanup, runPreExitCleanups, setExitHandler, setLaunchStateCapture, setRendererHandoff } from "../../../../src/tui/terminal/exit.js"
import { HANDOFF_SCREEN_ENV, holdHandoffScreen, releaseHandoffScreen } from "../../../../src/tui/terminal/handoff-screen.js"
import type { LaunchState } from "../../../../src/infra/update/distribution/launch-state.js"

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))

const NORMAL_SCREEN = "\x1b[?1049l\x1b[?25h"

/** Answers the listeners of `event` added since this call, so a test calls
 *  only those and never the listeners of the test runner. */
function addedListeners<Event extends "exit" | "SIGINT">(event: Event) {
  const before = new Set(process.listeners(event))
  return () => process.listeners(event).filter((listener) => !before.has(listener))
}

it("waits for every registered cleanup before leaving the TUI", async () => {
  const registered = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const exitObserved = Promise.withResolvers<void>()
  const exited = mock(() => { exitObserved.resolve() })
  registerPreExitCleanup(() => registered.promise)
  registerPreExitCleanup(() => second.promise)
  setExitHandler(exited)

  exitTUI()
  await flush()
  expect(exited).not.toHaveBeenCalled()

  registered.resolve()
  await flush()
  expect(exited).not.toHaveBeenCalled()

  second.resolve()
  await exitObserved.promise
  expect(exited).toHaveBeenCalledTimes(1)
  const forceExit = spyOn(process, "exit").mockImplementation(() => { throw new Error("terminal restoration bypassed") })
  try {
    expect(() => exitTUI()).not.toThrow()
    expect(forceExit).not.toHaveBeenCalled()
    expect(exited).toHaveBeenCalledTimes(1)
  } finally { forceExit.mockRestore() }
})

it("runs no cleanup of a project that left the terminal before the exit", async () => {
  const exitObserved = Promise.withResolvers<void>()
  setExitHandler(() => { exitObserved.resolve() })
  const gone = mock(async () => {})
  const kept = mock(async () => {})
  const release = registerPreExitCleanup(gone)
  registerPreExitCleanup(kept)
  release()

  exitTUI()
  await exitObserved.promise

  expect(gone).not.toHaveBeenCalled()
  expect(kept).toHaveBeenCalledTimes(1)
})

it("observes rejected cleanup and still leaves the TUI", async () => {
  const rejected = Promise.withResolvers<void>()
  const exitObserved = Promise.withResolvers<void>()
  const exited = mock(() => { exitObserved.resolve() })
  setExitHandler(exited)

  registerPreExitCleanup(() => rejected.promise)
  exitTUI()
  rejected.reject(new Error("runtime closed"))
  await exitObserved.promise

  expect(exited).toHaveBeenCalledTimes(1)
})

it("ends the wait for a cleanup that never settles, for the exit and for a caller that joins it", async () => {
  jest.useFakeTimers()
  try {
    const hung = mock(() => new Promise<void>(() => {}))
    const exited = mock(() => {})
    const joined = mock(() => {})
    registerPreExitCleanup(hung)
    setExitHandler(exited)

    exitTUI()
    const joining = runPreExitCleanups().then(joined)
    jest.advanceTimersByTime(2_999)
    await flush()
    expect(exited).not.toHaveBeenCalled()
    expect(joined).not.toHaveBeenCalled()

    jest.advanceTimersByTime(1)
    await joining
    expect(exited).toHaveBeenCalledTimes(1)
    await runPreExitCleanups()
    expect(hung).toHaveBeenCalledTimes(1)
  } finally { jest.useRealTimers() }
})

it("captures the place before it suspends the renderer, keeps exits off the handed-over terminal, and resumes on failure", async () => {
  const events: string[] = []
  const place: LaunchState = { version: 4, front: "/p", tabs: [{ project: "/p", sessionId: "s" }], places: [{ project: "/p", foreground: "s", scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {} }], modal: { kind: "none" } }
  const exited = mock(() => { events.push("exit") })
  setExitHandler(exited)
  setLaunchStateCapture(() => { events.push("capture"); return place })
  const resumed = Promise.withResolvers<void>()
  setRendererHandoff({ suspend: async () => { events.push("suspend") }, resume: async () => { await resumed.promise; events.push("resume") }, destroy: async () => { throw new Error("a resumed handoff must not destroy the renderer") }, discard: () => { throw new Error("a resumed handoff must not discard the renderer") } })

  const left = await leaveTerminal({ blank: false })
  expect(left.state).toBe(place)
  expect(events).toEqual(["capture", "suspend"])

  // A signal during the handoff must not reset a terminal the successor owns.
  const exits: unknown[] = []
  const exitSpy = spyOn(process, "exit").mockImplementation((code) => {
    exits.push(code)
    throw new Error("exited")
  })
  try {
    expect(() => exitTUI()).toThrow("exited")
  } finally {
    exitSpy.mockRestore()
  }
  expect(exited).not.toHaveBeenCalled()
  expect(exits).toEqual([0])

  const resuming = left.resume()
  await flush()
  expect(events).toEqual(["capture", "suspend"])
  resumed.resolve()
  await resuming
  expect(events).toEqual(["capture", "suspend", "resume"])
  exitTUI()
  await flush()
  expect(exited).toHaveBeenCalledTimes(1)
})

it("gives the normal screen back when a signal ends a successor that still shows the blank screen", () => {
  using write = spyOn(fs, "writeSync").mockImplementation(() => 0)
  using exit = spyOn(process, "exit").mockImplementation(() => { throw new Error("exited") })
  const interrupts = addedListeners("SIGINT")
  const exits = addedListeners("exit")
  try {
    holdHandoffScreen({ [HANDOFF_SCREEN_ENV]: "blank" })

    expect(interrupts()).toHaveLength(1)
    expect(() => interrupts()[0]?.("SIGINT")).toThrow("exited")
    expect(exit.mock.calls).toEqual([[130]])
    // A write on a closed terminal throws, and the process would stay alive.
    expect(write).not.toHaveBeenCalled()

    expect(exits()).toHaveLength(1)
    exits()[0]?.(130)
    expect(write.mock.calls).toEqual([[1, NORMAL_SCREEN]])
  } finally {
    releaseHandoffScreen()
  }
})

it("gives the normal screen back when a process exits after it blanked the terminal, until it cedes the terminal", async () => {
  using write = spyOn(fs, "writeSync").mockImplementation(() => 0)
  setRendererHandoff(null)
  const interrupts = addedListeners("SIGINT")
  const exits = addedListeners("exit")
  try {
    await leaveTerminal({ blank: true })
    write.mockClear()
    expect(exits()).toHaveLength(1)
    exits()[0]?.(0)
    expect(write.mock.calls).toEqual([[1, NORMAL_SCREEN]])

    // The handoff emits the exit event just before the exec, so a hold that
    // outlives `cede` would show the shell history on every restart.
    const left = await leaveTerminal({ blank: true })
    write.mockClear()
    const restoreScreen = left.cede()
    expect([...exits(), ...interrupts()]).toEqual([])
    expect(write).not.toHaveBeenCalled()
    restoreScreen()
    expect(write.mock.calls).toEqual([[1, NORMAL_SCREEN]])
  } finally {
    releaseHandoffScreen()
  }
})
